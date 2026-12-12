import { memo, useMemo, useRef, useState } from 'react'
import { ChevronRight, ChevronUp, Clock, FolderGit2, GitCompare, ListTree, MessageCircle, TriangleAlert, X } from 'lucide-react'
import { StateIcon, statusText } from './bits'
import type { Session, SessionPlan } from '../types'
import { groupPlanNodes, type nodeFacts } from '../lib/planProgress'
import { openPlanItems, planAlert, planSummary } from '../lib/planSummary'
import { planCaption } from '../lib/planCaption'
import { planRole, workerName } from '../lib/workerName'
import { safeToolText, toolRunSummary } from '../lib/toolRun'
import { taskHead } from '../lib/overview'
import { openSession, openWorktreeOverview, showPanel, useStore } from '../store'
import { ScrollList } from './ScrollList'
import { Button, Disclosure, IconButton, Popover, Select } from './ui'

type PlanNode = SessionPlan['nodes'][number]
const integrationLabel = {
  merged: 'Изменения объединены, требуется проверка', identical_edits: 'Совпадающие правки учтены',
  text_conflict: 'Обнаружен конфликт интеграции', checks_failed: 'Проверка объединённого результата не прошла',
  verified: 'Объединённый результат проверен', unknown: 'Исход интеграции требует сверки',
} as const

const NodeRow = memo(function NodeRow({ node, plan, group, label, icon, number }: ReturnType<typeof nodeFacts> & {
  node: PlanNode; plan: SessionPlan; number: number
}) {
  const session = useStore(st => node.sessionId ? st.sessions.find(s => s.id === node.sessionId) : undefined)
  const activity = useStore(st => {
    if (!session || group !== 'running' || session.lastEventKind !== 'tool_running') return ''
    const tool = st.messages[session.id]?.findLast(m => m.kind === 'tool')
    return tool?.tool?.status === 'running' ? toolRunSummary([tool], true, session.cwd) : ''
  })
  const path = node.integrationPath || session?.worktreePath || session?.cwd
  const detail = node.evidence?.summary
  const [expanded, setExpanded] = useState(false)
  const title = safeToolText(node.goal).trim() || session?.title || `Шаг ${number}`
  const role = planRole(plan, node)
  const worker = expanded && session ? workerName(session, plan, node).primary : ''
  const note = node.reason || planCaption(activity, title, node.workspace)
  return <div className="plan-node" data-state={group} data-node-id={node.id}>
    <div className="plan-node-head">
      <button type="button" className="plan-node-title" onClick={() => session ? openSession(session.id) : setExpanded(!expanded)}
        aria-expanded={session ? undefined : expanded} aria-description={session ? 'Открыть чат исполнителя' : undefined}>
        <span className="plan-number num">{number}.</span>
        <span className="plan-step-copy">
          <span className="plan-step-name">{title}</span>
          <span className="plan-state"><span aria-hidden><StateIcon state={icon} label={label} /></span>{label}
            {role && role !== title && <span className="plan-role">· {role}</span>}
          </span>
          {note && <span className="plan-secondary">{note}</span>}
        </span>
        {!session && <ChevronRight className="chev" aria-hidden />}
      </button>
      {session && <button type="button" className="icon-btn icon-btn-sm" aria-expanded={expanded} aria-label={`Подробности шага: ${title}`}
        data-tip="Подробности шага" onClick={() => setExpanded(!expanded)}><ChevronRight className="chev" aria-hidden /></button>}
    </div>
    {expanded && <div className="plan-node-details">
      {session && worker !== title && worker !== node.workspace && <p>Исполнитель · {worker}</p>}
      {(node.workspace || session?.branch) && <p>{[node.workspace, session?.branch].filter(Boolean).join(' · ')}</p>}
      {node.attemptRevision && <p>Попытка по редакции плана {node.attemptRevision}</p>}
      {!!node.dependencies?.length && <p>Зависит от {node.dependencies.map(id => plan.nodes.find(n => n.id === id)?.goal.split('\n')[0] ?? id).join(', ')}</p>}
      {node.integrationOutcome && <>
        <p>{integrationLabel[node.integrationOutcome.kind]}</p>
        {!!node.integrationOutcome.conflicts?.length && <p>{node.integrationOutcome.conflicts.join(', ')}</p>}
        {node.integrationOutcome.repairSessionId && node.integrationOutcome.repairSessionId !== node.sessionId &&
          <button type="button" className="link-btn" onClick={() => openSession(node.integrationOutcome!.repairSessionId!)}>Открыть чат интеграции</button>}
      </>}
      {detail && <p>{detail}</p>}
      {path && <div className="plan-actions">
        <Button size="sm" variant="ghost" icon={<FolderGit2 />} tip={path}
          onClick={() => { openWorktreeOverview(path); showPanel('files') }}>Файлы</Button>
        <Button size="sm" variant="ghost" icon={<GitCompare />} tip="Изменения в рабочей копии"
          onClick={() => { openWorktreeOverview(path); showPanel('changes') }}>Изменения</Button>
      </div>}
    </div>}
  </div>
})

export function PlanProgress({ plan, owner, live = false }: { plan?: SessionPlan; owner?: Session; live?: boolean }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const sessions = useStore(st => st.sessions)
  const waits = useStore(st => st.executionBudget?.waitReasons)
  const connected = useStore(st => st.conn === 'open')
  const task = useStore(st => owner?.taskId ? st.tasks.find(t => t.id === owner.taskId)?.title : undefined)
  const request = useStore(st => owner && st.transcripts[owner.id]?.first)
  const groups = useMemo(() => plan ? groupPlanNodes(plan, sessions, waits, connected) : [], [plan, sessions, waits, connected])
  const items = useMemo(() => openPlanItems(owner?.planOpen), [owner?.planOpen])
  if (!groups.length && !items.length) return null
  const { progress, status, current, remaining } = planSummary(groups, items.length, connected, plan?.settledAt)
  const accepted = groups.find(g => g.key === 'accepted')?.rows.length ?? 0
  const alerts = groups.map(g => planAlert(g.key))
  const alert = alerts.includes('error') ? 'error' : alerts.includes('ask') ? 'ask' : alerts.includes('unknown') ? 'unknown' : undefined
  const Icon = alert === 'error' ? TriangleAlert : alert === 'ask' ? MessageCircle : alert === 'unknown' ? Clock : ListTree
  const label = groups.length ? 'План команды' : 'План GigaCode'
  const chatStatus = owner && connected ? `Чат · ${statusText(owner)}` : ''
  const preview = [status || (!groups.length && chatStatus), current].filter(Boolean).join(' · ')
  const goal = live && open ? safeToolText(task || (request && taskHead(request.displayText || request.text)) || owner?.title || '') : ''
  const count = <span className="plan-count num">{progress}</span>
  const meter = plan && groups.length > 0 && <progress className="plan-meter" aria-label="Принято шагов"
    value={accepted} max={plan.nodes.length} aria-valuetext={progress} />
  const content = <div className="plan-node-list">
    {goal && <div className="plan-goal"><span>Цель</span>
      {goal.length > 150 ? <details><summary><ChevronRight className="chev" aria-hidden /><span>{goal}</span></summary></details> : goal}
    </div>}
    {plan && groups.length > 0 && <>
      {!connected && !plan.settledAt && remaining > 0 && <p className="plan-totals">Нет связи</p>}
      <PlanSteps groups={groups} plan={plan} />
      <PlanDependencies plan={plan} />
    </>}
    {items.length > 0 && <section className="plan-native">
      {!!groups.length && <h4>Открытые пункты GigaCode · {items.length}</h4>}
      <p className="plan-totals">{chatStatus || 'Нет связи'}</p>
      <ScrollList items={items} size={8} search={items.length > 12 ? { label: 'Поиск по пунктам', text: item => item.text } : undefined}
        render={item => <div key={item.index} className="plan-native-row"><span className="plan-number num">{item.index + 1}.</span>{item.text}</div>} />
    </section>}
  </div>
  if (!live) return <Disclosure className="ov-plan plan-progress" open={open} onToggle={setOpen} summary={<>
    <strong>{label}</strong>{count}{meter}
    {!open && status && <span className="plan-preview">{status}</span>}
    {!open && current && <span className="plan-current">{current}</span>}
  </>}>{open && content}</Disclosure>
  return <>
    <Button ref={anchor} size="sm" variant="ghost" className="chat-activity-toggle plan-trigger" data-alert={alert}
      aria-label={[label, progress, preview].filter(Boolean).join(' · ')}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}
      tip={preview || undefined}>
      <Icon aria-hidden /><span>План</span><span className="plan-count num">{plan?.nodes.length ? `${accepted} из ${plan.nodes.length}` : progress}</span>
      <ChevronUp aria-hidden className="chat-activity-chevron" />
    </Button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-center" preferAbove
      className="chat-activity-pop plan-pop" label={label}>
      <div className="plan-pop-head">
        <strong>{label}</strong>{count}
        <IconButton size="sm" label="Закрыть план" icon={<X />} onClick={() => { setOpen(false); anchor.current?.focus() }} />
      </div>
      {meter}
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

function PlanSteps({ groups, plan }: { groups: ReturnType<typeof groupPlanNodes>; plan: SessionPlan }) {
  const [filter, setFilter] = useState('all')
  const alerts = groups.filter(group => planAlert(group.key))
  const issues = filter === 'issues' && alerts.length > 0
  const active = issues || groups.some(group => group.key === filter) ? filter : 'all'
  const rows = useMemo(() => {
    const facts = new Map(groups.flatMap(g => g.rows.map(r => [r.node.id, r.status] as const)))
    return plan.nodes.map((node, i) => ({ node, number: i + 1, status: facts.get(node.id)! }))
      .filter(row => active === 'all' || (active === 'issues' ? planAlert(row.status.group) : row.status.group === active))
  }, [plan, groups, active])
  return <section className="plan-steps" aria-label="Шаги плана">
    {plan.nodes.length > 8 && groups.length > 1 && <div className="plan-filters">
      <Select size="sm" label="Состояние шагов" value={active} onChange={setFilter}
        options={[{ value: 'all', label: 'Все шаги' }, ...(alerts.length ? [{ value: 'issues', label: 'Требуют внимания' }] : []),
          ...groups.map(g => ({ value: g.key, label: `${g.label} · ${g.rows.length}` }))]} />
      {alerts.length > 0 && <Button size="sm" variant="ghost" aria-pressed={issues}
        onClick={() => setFilter(issues ? 'all' : 'issues')}>{issues ? 'Все шаги' : `Требуют внимания · ${alerts.reduce((n, g) => n + g.rows.length, 0)}`}</Button>}
    </div>}
    <ScrollList size={8} items={rows}
      search={plan.nodes.length > 12 ? { label: 'Поиск по шагам', text: ({ node, status }) => [node.goal, node.workspace, node.reason, status.label].join(' ') } : undefined}
      render={({ node, status, number }) => <NodeRow key={node.id} node={node} {...status} number={number} plan={plan} />} />
  </section>
}
