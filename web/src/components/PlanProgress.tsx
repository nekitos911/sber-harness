import { memo, useMemo, useRef, useState } from 'react'
import { ChevronRight, ChevronUp, Circle, CircleCheck, CircleDot, CircleMinus, Clock, FolderGit2, GitCompare, ListChecks, ListTree, MessageCircle, TriangleAlert, X } from 'lucide-react'
import { StateIcon } from './bits'
import type { Session, SessionPlan } from '../types'
import { groupPlanNodes, isSettledTeamPlan, type nodeFacts } from '../lib/planProgress'
import { findingNotice, nativePlan, planAlert, planSummary, safePlanText } from '../lib/planSummary'
import { planCaption } from '../lib/planCaption'
import { planRole, workerName } from '../lib/workerName'
import { safeToolText, toolRunSummary } from '../lib/toolRun'
import { firstTask, taskHead, taskText } from '../lib/overview'
import { splitAttachments } from '../lib/attachments'
import { showPastes } from '../lib/pastedText'
import { openSession, openWorktreeOverview, showPanel, useStore } from '../store'
import { ScrollList } from './ScrollList'
import { PlanActionBar, PlanDecision, type PlanChoice } from './PlanActions'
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
  const role = node.sessionId && !session ? 'Чат удалён' : session?.archived ? 'Чат в архиве' : planRole(plan, node)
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

const nativeStates = {
  completed: { icon: CircleCheck, label: 'Выполнено' },
  in_progress: { icon: CircleDot, label: 'В работе' },
  pending: { icon: Circle, label: 'Ожидает' },
  cancelled: { icon: CircleMinus, label: 'Отменён' },
  open: { icon: Circle, label: 'Открытый шаг' },
}

function NativeSteps({ data, mixed }: { data: NonNullable<ReturnType<typeof nativePlan>>; mixed: boolean }) {
  const { items, notice, progress, revision, current } = data
  const workingIndex = items.findLast(item => item.status === 'in_progress')?.index ?? -1
  return <section className="plan-native" aria-label="Шаги GigaCode">
    {mixed && <h4>План GigaCode · {progress}{revision && ` · Версия ${revision}`}</h4>}
    {notice && <p className="plan-notice" role="status"><Clock aria-hidden />{notice}</p>}
    <ScrollList items={items} size={8} search={items.length > 12 ? { label: 'Поиск по пунктам', text: item => item.text } : undefined}
      render={item => {
        const { icon: Marker, label } = nativeStates[item.status]
        const active = item.status === 'in_progress'
        const waitingEarlier = item.status === 'pending' && item.index < workingIndex
        return <div key={item.index} className="plan-native-row" data-state={item.status}
          aria-current={active && current ? 'step' : undefined}>
          <Marker aria-hidden />
          <span className="plan-native-text">{item.text}</span>
          <span className={active || waitingEarlier || item.status === 'cancelled' ? 'plan-native-state' : 'sr-only'}>{label}</span>
        </div>
      }} />
  </section>
}

export function PlanProgress({ plan, owner, live = false }: { plan?: SessionPlan; owner?: Session; live?: boolean }) {
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState<PlanChoice>()
  const anchor = useRef<HTMLButtonElement>(null)
  const sessions = useStore(st => st.sessions)
  const waits = useStore(st => st.executionBudget?.waitReasons)
  const connected = useStore(st => st.conn === 'open')
  const task = useStore(st => plan && owner?.taskId ? st.tasks.find(t => t.id === owner.taskId)?.title : undefined)
  const request = useStore(st => {
    if (!live || !open || !owner) return
    const meta = st.transcripts[owner.id]
    return meta?.first ?? (!meta?.before && !meta?.offset ? firstTask(st.messages[owner.id] ?? []) : null)
  })
  const groups = useMemo(() => plan ? groupPlanNodes(plan, sessions, waits, connected) : [], [plan, sessions, waits, connected])
  const native = useMemo(() => nativePlan(owner, connected), [owner, connected])
  const team = groups.length > 0
  const settled = !!plan && isSettledTeamPlan(plan)
  const primaryTeam = team && (!settled || !native)
  const original = useMemo(() => {
    if (team || !request) return ''
    const { text } = splitAttachments(request.displayText || request.text)
    return safePlanText(taskText(showPastes(text).text))
  }, [team, request])
  if (!team && !native) return null
  const summary = planSummary(groups, native?.remaining ?? 0, connected, plan?.settledAt)
  const { progress, status, current } = !primaryTeam && native
    ? { progress: native.progress, status: native.notice, current: native.current } : summary
  const accepted = groups.find(g => g.key === 'accepted')?.rows.length ?? 0
  const findings = findingNotice(groups)
  const alerts = groups.map(g => planAlert(g.key))
  const alert = settled ? undefined
    : alerts.includes('error') ? 'error' : alerts.includes('ask') ? 'ask' : alerts.includes('unknown') ? 'unknown' : undefined
  const Icon = alert === 'error' ? TriangleAlert : alert === 'ask' ? MessageCircle : alert === 'unknown' ? Clock : primaryTeam ? ListTree : ListChecks
  const teamLabel = settled ? 'Прошлый план команды' : 'План команды'
  const label = primaryTeam ? teamLabel : 'План GigaCode'
  const pastCaption = groups.some(group => group.key === 'failed') || findings ? 'Прошлый план с ошибками' : 'Прошлый план'
  const preview = [status, current].filter(Boolean).join(' · ')
  const goal = team && live && open ? safeToolText(task || (request && taskHead(request.displayText || request.text)) || owner?.title || '') : ''
  const heading = <strong>{label}{!primaryTeam && native?.revision && <span className="plan-revision">Версия {native.revision}</span>}</strong>
  const count = <span className="plan-count num" aria-live={live ? 'polite' : undefined}>{progress}</span>
  const meter = plan && groups.length > 0 && <progress className="plan-meter" aria-label="Принято шагов"
    value={accepted} max={plan.nodes.length} aria-valuetext={progress} />
  const content = <div className="plan-node-list" tabIndex={live ? 0 : undefined}>
    {native && !primaryTeam && <NativeSteps data={native} mixed={false} />}
    {team && !primaryTeam && <p className="plan-totals"><strong>{teamLabel}</strong> · {summary.progress}</p>}
    {goal && <div className="plan-goal"><span>Цель</span>
      {goal.length > 80 ? <details><summary><ChevronRight className="chev" aria-hidden /><span>{goal}</span></summary></details> : goal}
    </div>}
    {plan && groups.length > 0 && <>
      {!connected && !plan.settledAt && summary.remaining > 0 && <p className="plan-totals">Нет связи</p>}
      {findings && <p className="plan-totals plan-findings"><TriangleAlert size={14} aria-hidden />{findings}</p>}
      <PlanSteps groups={groups} plan={plan} />
      <PlanDependencies plan={plan} />
    </>}
    {native && primaryTeam && <NativeSteps data={native} mixed />}
    {original && <details className="plan-request" onToggle={event => {
      if (event.currentTarget.open) event.currentTarget.scrollIntoView({ block: 'start', inline: 'nearest' })
    }}>
      <summary><ChevronRight className="chev" aria-hidden />Исходный запрос</summary>
      <p>{original}</p>
    </details>}
  </div>
  if (!live) return <Disclosure className="ov-plan plan-progress" open={open} onToggle={setOpen} summary={<>
    {heading}{count}{primaryTeam && meter}
    {!open && status && <span className="plan-preview">{status}</span>}
    {!open && current && <span className="plan-current">{current}</span>}
  </>}>{open && content}</Disclosure>
  return <>
    <Button ref={anchor} size="sm" variant="ghost" className="chat-activity-toggle plan-trigger" data-alert={alert} data-native={!primaryTeam || undefined}
      aria-label={[primaryTeam && settled ? pastCaption : label, progress, preview].filter(Boolean).join(' · ')}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}
      tip={open ? undefined : preview || undefined}>
      <Icon aria-hidden /><span>{primaryTeam && settled ? pastCaption : 'План'}</span>
      {!(primaryTeam && settled) && <span className="plan-count num">{primaryTeam && plan ? `${accepted} из ${plan.nodes.length}` : native?.count}</span>}
      <ChevronUp aria-hidden className="chat-activity-chevron" />
    </Button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-center" preferAbove
      className={team ? 'chat-activity-pop plan-pop' : 'chat-activity-pop plan-pop plan-native-pop'} label={label}>
      <div className="plan-pop-head">
        {heading}{count}
        <IconButton size="sm" label="Свернуть план" icon={<X />} onClick={() => { setOpen(false); anchor.current?.focus() }} />
      </div>
      {primaryTeam && meter}
      {content}
      {open && plan && owner?.canManagePlan && plan.owner === owner.id &&
        <PlanActionBar owner={owner} plan={plan} choose={item => { setOpen(false); setChoice(item) }} />}
    </Popover>
    {choice && plan && owner && <PlanDecision owner={owner} plan={plan} choice={choice}
      onClose={() => { setChoice(undefined); anchor.current?.focus() }} />}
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
