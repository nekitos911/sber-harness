import { memo, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { ArrowRight, Bot, Check, ChevronRight, Circle, CircleHelp, ExternalLink, GitCommitHorizontal, MessageSquare, ShieldAlert, TriangleAlert, User, Workflow } from 'lucide-react'
import { getState, openDialog, openSession, openTask, openWorktree, openWorktreeOverview, showPanel, useStore, wtKey, type RecordedEditRef } from '../../store'
import { ensureMessages } from '../../ws'
import { basename, fullTime, normPath, plural, ROLE, statusLabel, subTitle } from '../../lib/format'
import { checkStatusLabels } from '../../lib/agentChip'
import { api, errorText, qs } from '../../api'
import { gsLetter, openChatFile, openChatFileDiff, openRecordedFileDiff, splitPath, useGit, useRelatedWorktrees } from '../../lib/git'
import { runAction, useActionJob } from '../../lib/jobs'
import { chatDiff } from '../../lib/chatDiff'
import { activeWorkerIssue, answerWaitLabel, dur, teamProgress, sessionVisualState, workflowStage } from '../../lib/sessionState'
import { standaloneRegistryAgents } from '../../lib/sidebarAgents'
import { useStateLine } from '../../lib/live'
import { useNow } from '../../lib/useNow'
import { splitAttachments } from '../../lib/attachments'
import { bucket, descendants, firstTask, gotoMessage, places, rejectedVerification, taskHead, taskText, timeline, verificationRetry, workerGroup, workerResult, workSnapshot, type ChatEvent, type TreeNode } from '../../lib/overview'
import type { GitStatus, Message, Session, SubAgent, Task } from '../../types'
import { Branch, Skeleton, StatusIcon, SubStateIcon, subStateLabel } from '../bits'
import { Disclosure } from '../ui'
import { DiffLines } from '../DiffLines'
import { Markdown } from '../Markdown'
import { localEdit } from '../chat/turnItems'
import { TeamTreeList } from './TeamTrees'
import { builtInLabel, planRole, workerName, workerPlan } from '../../lib/workerName'
import { duplicateChatLabels } from '../../lib/workContext'
import { planHeadline } from '../../lib/planCaption'
import { nodeStatus } from '../../lib/planProgress'
import { PlanProgress } from '../PlanProgress'
import { ScrollList } from '../ScrollList'

/** The chat's original task: one line (a command with its task key and title) and its full text without the preamble. */
export function chatTask(m: Message, task?: Task | null) {
  const { text, paths } = splitAttachments(m.text)
  const head = taskHead(text, task ? { key: task.externalId ?? task.id, title: task.title } : null)
  return { head: head || (paths.length ? `Вложений: ${paths.length}` : ''), full: taskText(text) }
}

export function OverviewTab({ sessionId }: { sessionId: string }) {
  const session = useStore((s) => s.sessions.find((x) => x.id === sessionId))
  const sessions = useStore((s) => s.sessions)
  const tail = useStore((s) => s.messages[sessionId])
  const task = useStore((s) => s.tasks.find((t) => t.id === session?.taskId))
  const tasks = useStore((s) => s.tasks)
  const registry = useStore((s) => s.subagents[sessionId])
  const nodes = useMemo(() => descendants(sessions, sessionId), [sessions, sessionId])
  useEffect(() => ensureMessages(sessionId), [sessionId])
  const work = useRelatedWorktrees(session?.cwd ?? '', session ? sessionId : null)
  const evidence = work.transcripts[sessionId]
  const list = tail || evidence?.length ? evidence ?? tail : undefined
  const original = useStore(st => st.transcripts[sessionId]?.first)
  if (!session) return null
  const owner = session.plan && sessions.find(s => s.orchestrationPlan?.id === session.plan!.planId)
  const ownNode = owner?.orchestrationPlan?.nodes.find(n => n.sessionId === session.id)
  const plan = session.orchestrationPlan
  const first = original ?? (list && firstTask(list))
  const t = ownNode ? { head: planHeadline(ownNode.goal), full: ownNode.goal }
    : session.role === 'reviewer' && session.parentId ? { head: session.title, full: session.title }
    : first ? chatTask(first, task) : null
  const snapshot = workSnapshot(session, tail ?? list ?? [], nodes.map(n => n.s))
  const rejected = rejectedVerification(session, tail ?? list ?? [])
  const answer = snapshot.result && (snapshot.messageId
    ? <button type="button" className="link-file" onClick={() => gotoMessage(sessionId, snapshot.messageId!)}>{snapshot.result}</button>
    : <span>{snapshot.result}</span>)
  const hasPlan = !!plan?.nodes.length || !!session.planOpen?.some(step => step.trim())
  const step = session.status === 'done' || hasPlan && session.status === 'running' &&
    !session.waitingFor && !session.stalled && !tail?.some(m => m.turn === session.turnCount && m.tool?.status === 'running') ? '' : snapshot.step

  return (
    <div className="ov">
      <section className="wpanel-section ov-goal">
        <h3 className="sr-only">Цель</h3>
        {task && (
          <div className="ov-task">
            <button type="button" className="link-file mono" onClick={() => openTask(task.id)} data-tip="Открыть на доске">{task.externalId ?? task.id}</button>
            <span className="muted">{task.externalStatus ?? statusLabel(task.status)}</span>
            {task.externalUrl && <a className="icon-btn icon-btn-sm" href={task.externalUrl} target="_blank" rel="noreferrer noopener" aria-label="Открыть в трекере" data-tip="Открыть в трекере"><ExternalLink /></a>}
          </div>
        )}
        {owner && ownNode && <div className="ov-assignment">
          <strong>{planRole(owner.orchestrationPlan!, ownNode) || 'Исполнитель'}</strong>
          <button type="button" className="link-file" onClick={() => openSession(owner.id)}>К координатору <ArrowRight aria-hidden /></button>
        </div>}
        {!list && !t ? <Skeleton rows={2} label="Загрузка чата…" />
          : t?.head ? <TaskFold overview head={planHeadline(t.head)} full={t.full} onTop={() => first && gotoMessage(sessionId, first.id)} />
            : <p className="muted">{nodes.length ? session.title : 'У чата пока нет задачи.'}</p>}
        <Attention session={session} nodes={nodes} messages={list} />
        {hasPlan && <PlanProgress key={`${sessionId}:${plan?.id ?? ''}`} plan={plan} owner={session} />}
        {step && <div className="ov-snapshot"><strong>Текущий шаг</strong><span>{step}</span></div>}
        {!!task?.deps.length && <div className="panel-facts"><strong>Зависимости задачи</strong>{task.deps.map((id) => {
          const dep = tasks.find((t) => t.id === id)
          return dep ? <button className="link-file" key={id} onClick={() => openTask(id)}>{dep.title} · {dep.status === 'done' ? 'готово' : 'ожидается'}</button>
            : <span key={id}>{id} · нет данных</span>
        })}</div>}
        {task?.checks && <p>Проверки задачи · {checkStatusLabels[task.checks.state]} · раунд {task.checks.round}</p>}
        {session.nativeWorkflow && <div className="ov-verification">
          {rejected ? <button type="button" className="ov-verification-link" onClick={() => gotoMessage(sessionId, rejected)}>
            <TriangleAlert aria-hidden />Итоговый отчёт не принят<ChevronRight aria-hidden />
          </button> : <h3 className="ov-stage">{workflowStage(session.nativeWorkflow)}</h3>}
          <WorkflowProgress key={session.id} session={session} workflow={session.nativeWorkflow} />
        </div>}
        {answer && (rejected || session.nativeWorkflow && snapshot.result.length > 150
          ? <Disclosure key={snapshot.messageId ?? session.id} className="ov-response" summary={snapshot.label}>
              <div className="ov-snapshot">{answer}</div>
            </Disclosure>
          : <div className="ov-snapshot"><strong>{snapshot.label}</strong>{answer}</div>)}
        {task?.review?.state === 'changes_requested' && <ReviewFindings review={task.review} />}
        {ownNode && !snapshot.step && !snapshot.result && <p className="muted">{nodeStatus(ownNode, session)}</p>}
        {session.report?.verdict === 'INCONCLUSIVE' && <p className="ov-stage-reason">{session.report.reason}</p>}
      </section>
      <WorkerSections nodes={nodes} session={session} registry={registry} />
      {work.workspaces.some((w) => w.kind === 'root' && wtKey(w.path) === wtKey(session.cwd))
        ? <TeamTreeList cwd={session.cwd} section="changes" observed={work} id={sessionId} onlyRelated /> : <WorkSummary session={session} work={work} />}
      <Changes list={work.messages} cwd={session.cwd} sessions={work.here} />
      {list && <Timeline list={list} kids={nodes.filter((n) => n.depth === 0).map((n) => n.s)} sessionId={sessionId} sessions={sessions} />}
    </div>
  )
}

type NativeWorkflow = NonNullable<Session['nativeWorkflow']>
type Requirement = { id: string; text: string; verified: boolean; evidence?: string }
type Method = { id: string; name: string; phase: string; source?: string; channel?: string; reason?: string; bytes?: number; totalBytes?: number; state: keyof typeof METHOD_STATE }
type WorkflowSource = { kind: string; path: string; status?: string; classification?: string; reason?: string; observedAt?: number; attemptedAt?: number; digest?: string }
type WorkflowIssue = { id: string; state: string; kind: string; requirementId?: string; tool?: string; observation?: string }
type WorkflowDetails = { requirements: Requirement[]; issues?: WorkflowIssue[]; mode?: string; change?: string; authority?: string; sources?: WorkflowSource[]; skills?: Method[] }
const METHOD_STATE = {
  available: 'Доступен', discovered: 'Найден', selected: 'Выбран', recommended: 'Рекомендован',
  delivered: 'Выдержка', excerpt: 'Выдержка', partial: 'Часть текста', full: 'Полный текст',
  'native-observed': 'Загружен в CLI', skipped: 'Пропущен', unavailable: 'Недоступен',
}
const METHOD_STAGE: Record<string, string> = { requirements: 'Разбор', implementation: 'Реализация', review: 'Ревью', completion: 'Проверка' }
const METHOD_CHANNEL: Record<string, string> = {
  prompt: 'В контексте хода', 'tool-response': 'В ответе инструмента этапа', 'workflow-skill': 'Через workflow_skill',
}
const METHOD_MODE: Record<string, string> = {
  'normal': 'Реализация по описанию', 'documentation-only': 'Подготовка документации', 'sdd': 'Реализация по SDD',
  'follow-up': 'Продолжение работы', 'question': 'Анализ',
}
const PROFILE_LABEL: Record<NativeWorkflow['profile'], string> = { FAST: 'Низкий', STANDARD: 'Стандартный', STRICT: 'Повышенный' }
const SOURCE_STATE: Record<string, string> = { read: 'Прочитан', unavailable: 'Недоступен', discovered: 'Обнаружен', referenced: 'Указан в постановке', stale: 'Изменился' }
const SOURCE_CLASS: Record<string, string> = { unknown: 'Назначение не подтверждено', potential: 'Возможно, относится к задаче',
  reference: 'Справочная ссылка', required: 'Обязательный источник', 'not-applicable': 'Вне области задачи' }
const VERIFICATION_SOURCE: Record<string, string> = {
  'agent-report': 'Отчёт исполнителя', 'local-check': 'Проверка проекта',
  'observed-tools': 'Результаты инструментов', 'accepted-results': 'Принятые результаты исполнителей',
  'observed-verify': 'Отдельная проверка OpenSpec',
  'spec-validation-and-observed-tools': 'Валидация спецификации и проверка поведения',
  'compatibility-check': 'Проверка совместимости',
}

function WorkflowSkills({ skills }: { skills: Method[] }) {
  const active = skills.filter(s => ['selected', 'recommended', 'delivered', 'excerpt', 'partial', 'full', 'native-observed'].includes(s.state))
  const others = skills.filter(s => !active.includes(s))
  const row = (s: Method) => <details key={s.id} className="ov-skill">
    <summary>
      <ChevronRight className="ov-skill-chevron" aria-hidden />
      <span>{s.name}</span>
      <small>{METHOD_STATE[s.state]}</small>
    </summary>
    <dl>
      {METHOD_STAGE[s.phase] && <><dt>Этап</dt><dd>{METHOD_STAGE[s.phase]}</dd></>}
      {s.channel && METHOD_CHANNEL[s.channel] && <><dt>Доставка</dt><dd>{METHOD_CHANNEL[s.channel]}</dd></>}
      {s.reason && <><dt>Причина</dt><dd>{s.reason}</dd></>}
      {typeof s.bytes === 'number' && typeof s.totalBytes === 'number' && <><dt>Передано</dt><dd>{s.bytes} из {s.totalBytes} байт</dd></>}
      {s.source && <><dt>Файл</dt><dd><code>{s.source}</code></dd></>}
    </dl>
  </details>
  return <section className="ov-workflow-skills" aria-label="Навыки">
    {active.length > 0 && <><h4>Навыки</h4><ScrollList items={active} size={4} render={row} /></>}
    {others.length > 0 && <Disclosure summary={<>{active.length ? 'Другие навыки' : 'Доступность навыков'} <span className="num muted">{others.length}</span></>}>
      <ScrollList size={6} items={others} render={row} />
    </Disclosure>}
  </section>
}

function RetryVerification({ sessionId, attemptId, review }: { sessionId: string; attemptId: string; review: boolean }) {
  const key = `workflow-retry:${sessionId}:${attemptId}`
  const job = useActionJob(key)
  const [sent, setSent] = useState(false)
  const label = review ? 'Повторить с ревью' : 'Повторить проверку'
  const confirm = () => openDialog({
    kind: 'confirm', title: label + '?', ok: label,
    text: 'В этом чате начнётся новый ход на текущем снимке проекта. Требования останутся прежними.' +
      (review ? ' Для повторной проверки потребуется новое независимое ревью.' : ''),
    onConfirm: () => void runAction(key, 'Отправляем запрос на повторную проверку', async () => {
      const current = getState().sessions.find(s => s.id === sessionId)
      if (!current || verificationRetry(current) !== attemptId || !!current.nativeWorkflow?.retryRequiresReview !== review) {
        throw new Error('Состояние чата изменилось. Сверьте последнюю проверку.')
      }
      await api('POST', `/sessions/${encodeURIComponent(sessionId)}/workflow/retry`, {
        attemptId, clientMessageId: crypto.randomUUID(),
      })
      setSent(true)
    }, { confirmOutcome: true }),
  })
  return sent ? <p role="status" className="ov-stage-reason">Запрос на проверку отправлен.</p>
    : <button type="button" className="btn btn-sm ov-retry" disabled={!!job} onClick={confirm}>{label}</button>
}

function WorkflowProgress({ session, workflow }: { session: Session; workflow: NativeWorkflow }) {
  const sessionId = session.id
  const attempt = verificationRetry(session)
  const [open, setOpen] = useState(false)
  const [retry, setRetry] = useState(0)
  const [details, setDetails] = useState<WorkflowDetails | null>(null)
  const [error, setError] = useState('')
  const { phase, revision, required, verified, reason, reviewProgress, change, verifyName } = workflow
  const reviewed = !workflow.retryRequiresReview && reviewProgress && reviewProgress.required > 0 &&
    reviewProgress.models.length === reviewProgress.required
  const sourceReceipt = useStore((state) => state.messages[sessionId]?.findLast((message) => message.tool?.name === 'workflow_read_source')?.id)
  useEffect(() => {
    if (!open) return
    let active = true
    setDetails(null)
    setError('')
    api<WorkflowDetails>('GET', `/sessions/${encodeURIComponent(sessionId)}/workflow`)
      .then((result) => { if (active) setDetails(result) })
      .catch((e) => { if (active) setError(errorText(e)) })
    return () => { active = false }
  }, [open, sessionId, phase, revision, required, verified, workflow.methodRevision, workflow.openIssues, workflow.retryAttemptId, retry, sourceReceipt])
  const items = details?.requirements
  const issues = details?.issues?.filter((issue) => issue.state === 'open') ?? []
  return <>
    {reason && <p className="ov-stage-reason">{reason}</p>}
    {(reviewProgress || change) && <div className="ov-checks" role="group" aria-label="Проверки результата">
      {reviewProgress && <div>
        {reviewed ? <Check aria-label="Пройдено" role="img" /> : <Circle aria-hidden />}
        <span>{workflow.retryRequiresReview ? 'Прошлое ревью' : 'Ревью'} <span className="nowrap">{reviewProgress.models.length} из {reviewProgress.required}</span></span>
        <span className="muted">{reviewProgress.models.join(' · ') || (phase === 'reviewing' ? 'Идёт ревью' : 'Нет одобрений')}</span>
      </div>}
      {change && <div>
        {workflow.trust === 'observed-verify' ? <Check aria-label="Пройдено" role="img" /> : <Circle aria-hidden />}
        <span>{verifyName || 'OpenSpec verify'}</span>
        <span className="muted">{workflow.missingResource === 'verify' ? 'Недоступна' : change}</span>
      </div>}
    </div>}
    {attempt && <RetryVerification key={attempt} sessionId={sessionId} attemptId={attempt} review={!!workflow.retryRequiresReview} />}
    {phase === 'blocked' && workflow.documentationAlternative?.kind === 'markdown' && <p className="ov-plan-row">
      <span>Можно продолжить в этом чате</span><code>{workflow.documentationAlternative.prompt}</code>
    </p>}
    <Disclosure className="ov-plan" open={open} onToggle={setOpen} summary={<>
      {!!workflow.openIssues && <strong>Открытые замечания · {workflow.openIssues}</strong>}
      {required > 0 ? <>{!workflow.openIssues && <strong>Требования</strong>}<span className="muted num">Подтверждено {verified} из {required}</span></>
        : !workflow.openIssues && <strong>Подробности проверки</strong>}
    </>}>
    {required > 0 && <div className="ov-proof-summary">
      {verified > 0 && <progress className="plan-meter" aria-label="Подтверждено требований" value={verified} max={required} />}
      {verified < required && reviewed &&
        <span>Ревью пройдено. Для приёмки нужны результаты проверок по каждому пункту.</span>}
    </div>}
    {issues.length > 0 && <ScrollList size={5} items={issues} render={(issue) => {
      const requirement = items?.find((item) => item.id === issue.requirementId)
      const label = issue.kind === 'infrastructure' ? 'Проверка недоступна' : 'Проверка выявила проблему'
      const observation = issue.observation
      return <div key={issue.id} className="ov-plan-row">
        <strong>{requirement?.text ?? label}</strong>
        {observation && <button type="button" className="link-file" onClick={() => gotoMessage(sessionId, observation)}>
          Открыть результат проверки{issue.tool ? ` · ${issue.tool}` : ''}
        </button>}
      </div>
    }} />}
    {error ? <div className="ov-plan-row" role="status">{error}<button type="button" className="link-file" onClick={() => setRetry((n) => n + 1)}>Повторить загрузку</button></div>
      : !items ? <Skeleton rows={2} label="Загрузка требований" />
      : items.length > 0 && <ScrollList size={8} items={items} render={(item) =>
        <div className="ov-requirement" key={item.id} data-verified={item.verified || undefined}>
          {item.verified ? <Check aria-label="Проверено" role="img" /> : <Circle aria-label="Ожидает проверки" role="img" />}
          {item.evidence ? <details><summary>{item.text}</summary><p>{item.evidence}</p></details> : <span>{item.text}</span>}
        </div>} />}
    {details && <Disclosure className="ov-workflow-details" summary={details.sources?.length ? 'Источники и параметры' : details.skills?.length ? 'Навыки и параметры' : 'Параметры выполнения'}>
      {!!details.skills?.length && <WorkflowSkills skills={details.skills} />}
      <div className="ov-plan-row">
      {details.mode && METHOD_MODE[details.mode] && <span>{METHOD_MODE[details.mode]}</span>}
      <span className="muted">Риск · {PROFILE_LABEL[workflow.profile]}</span>
      {workflow.trust && VERIFICATION_SOURCE[workflow.trust] && <span>{VERIFICATION_SOURCE[workflow.trust]}</span>}
      {workflow.reviewRequired && !reviewProgress && <span>Независимое ревью включено</span>}
      {details.change && <span>OpenSpec · <code>{details.change}</code></span>}
      {details.authority && <span className="muted">Источник задачи · {details.authority}</span>}
      {details.sources?.map((source) => {
        const time = source.attemptedAt ?? source.observedAt
        const label = `${source.kind === 'sa' ? 'СА' : source.kind === 'sdd' ? 'SDD' : 'Источник'} · ${basename(source.path) || source.path}`
        return <div key={source.kind + ':' + source.path}>
          {/^(https?):\/\//i.test(source.path)
            ? <a className="link-file" href={source.path} target="_blank" rel="noreferrer noopener">{label}</a>
            : <button type="button" className="link-file" onClick={() => void openChatFile(session.cwd, source.path)}>{label}</button>}
          <span className="muted">{[source.classification && SOURCE_CLASS[source.classification], source.status && SOURCE_STATE[source.status]]
            .filter(Boolean).map((text) => ` · ${text}`).join('')}</span>
          {time && <span className="muted"> · {fullTime(time)}</span>}
          {source.reason && <div className="muted">{source.reason}</div>}
          {source.digest && <details><summary>SHA-256</summary><code>{source.digest}</code></details>}
        </div>
      })}
    </div></Disclosure>}
    </Disclosure>
  </>
}

function ReviewFindings({ review }: { review: NonNullable<Task['review']> }) {
  const reviewer = useStore((s) => s.sessions.find((session) => session.id === review.reviewerSessionId))
  return <Disclosure className="ov-plan" summary={<strong>Ревью требует доработки</strong>}>
    <div className="ov-plan-row">
      {review.findings && <Markdown text={review.findings} />}
      {reviewer && <button type="button" className="link-file" onClick={() => openSession(reviewer.id)}>Открыть чат ревью</button>}
    </div>
  </Disclosure>
}
function Attention({ session, nodes, messages }: { session: Session; nodes: TreeNode[]; messages?: Message[] }) {
  const state = sessionVisualState(session)
  const awaiting = state === 'waiting_answer' || state === 'waiting_permission' || state === 'auth'
  const waiting = nodes.find(({ s }) => !s.archived && (s.waitingFor || s.phase === 'auth') && !s.waitingForCoordinator && !s.pendingPlanQuestions?.length && !s.delegatedPermissionId)
  const failed = nodes.find(({ s }) => !s.archived && workerGroup(s, sessionVisualState(s)) === 'fail' &&
    (!s.plan || s.parentId !== session.id || activeWorkerIssue(s, session.orchestrationPlan)))
  const ownError = state === 'error' || state === 'interrupted'
  const helper = awaiting ? undefined : (waiting ?? (ownError ? undefined : failed))?.s
  const target = helper || session
  const current = sessionVisualState(target)
  if (target.waitingForCoordinator || target.pendingPlanQuestions?.length || target.delegatedPermissionId) return null
  const action = current === 'waiting_answer' ? ['question', 'Ответить на вопрос']
    : current === 'waiting_permission' ? ['permission', 'Решить запрос доступа']
      : current === 'auth' ? ['auth', 'Войти в GigaCode']
        : current === 'error' || current === 'interrupted' || (helper && failed?.s === helper) ? ['error', 'Посмотреть сбой хода'] : null
  if (!action) return null
  const message = helper ? null : messages?.findLast((m) =>
    (m.kind === action[0] || (action[0] === 'auth' && m.link) ||
      (action[0] === 'question' && m.options?.length && m.kind !== 'permission')) &&
    !m.question?.answered && !m.question?.resolved && !m.question?.answer &&
    !m.permission?.answered && !m.permission?.resolved && !m.permission?.choice,
  )
  const go = helper ? () => openSession(helper.id) : message ? () => gotoMessage(session.id, message.id) : undefined
  const body = <><span className="ov-next-icon" aria-hidden>{action[0] === 'error' ? <TriangleAlert /> : <CircleHelp />}</span>
    <span className="ov-next-text"><strong>{!go && action[0] === 'error' ? 'Ход прервался' : action[1]}</strong>
      {helper && <span className="ellipsis">{subTitle(helper.title)?.[1] ?? helper.title}</span>}
    </span>
  </>
  return go ? <button type="button" className="ov-next" onClick={go} data-tip={helper?.title} data-tip-trunc>
    {body}<ArrowRight className="ov-next-arrow" aria-hidden />
  </button> : <div className="ov-next">{body}</div>
}

const GROUPS = [
  ['fail', 'Ошибки'], ['wait', 'Ждут решения'], ['run', 'В работе'], ['queued', 'Ждут запуска'], ['stop', 'Остановлены'], ['done', 'Без активности'],
] as const

function registryGroup(state: SubAgent['state']): (typeof GROUPS)[number][0] {
  switch (state) {
    case 'failed': case 'interrupted': case 'unverifiable': return 'fail'
    case 'waiting': case 'blocked': return 'wait'
    case 'queued': return 'queued'
    case 'working': case 'restarting': case 'compacting': return 'run'
    default: return 'done'
  }
}

function WorkerSections({ nodes, session, registry }: {
  nodes: TreeNode[]; session: Session; registry?: { items: SubAgent[]; problems: string[] }
}) {
  const items = registry?.items.length ? standaloneRegistryAgents(registry.items, [session, ...nodes.map(n => n.s)]) : []
  if (!nodes.length && !items.length && !registry?.problems.length) return null
  const home = normPath(session.worktreePath || session.cwd)
  const total = nodes.length + items.length
  const { summary } = teamProgress(nodes.map(n => n.s))
  return <section className="wpanel-section ov-workers">
    <Disclosure defaultOpen={!session.orchestrationPlan && (nodes.some(({ s }) => !s.archived && !['done', 'stop'].includes(workerGroup(s, sessionVisualState(s)))) ||
      items.some((s) => registryGroup(s.state) !== 'done'))} summary={<><strong>Команда</strong>
      <span className="muted ov-section-end num" data-tip={summary || undefined}>{total}</span>
    </>}>
      {summary && <p className="ov-team-summary">{summary}</p>}
      {GROUPS.map(([group, label]) => {
        const chats = nodes.filter(({ s }) => workerGroup(s, sessionVisualState(s)) === group)
        const internal = items.filter((s) => registryGroup(s.state) === group)
        const rows = [...chats, ...internal]
        if (!rows.length) return null
        const summary = <><strong>{label}</strong> <span className="muted num">{rows.length}</span></>
        const body = <ScrollList size={8} items={rows}
          search={rows.length > 8 ? {
            label: 'Имя или путь исполнителя',
            text: (r) => 's' in r ? `${r.s.title} ${r.s.worktreePath || r.s.cwd} ${r.s.agent}` : r.name,
          } : undefined}
          render={(r) => 's' in r ? <SubRow key={r.s.id} n={r} home={home} compact /> : <div key={r.id} className="ov-registry-row">
            <SubStateIcon state={r.state} />
            <span tabIndex={0} className="ellipsis grow" data-tip={[r.name, r.lastText].filter(Boolean).join('\n')}>{r.name}</span>
            <span className="muted">{subStateLabel(r.state)}</span>
          </div>}
        />
        return group === 'done' && rows.length > 3 ? <Disclosure key={group} className="ov-worker-group" summary={summary}>{body}</Disclosure>
          : <div key={group} className="ov-worker-group" data-group={group}><h4>{summary}</h4>{body}</div>
      })}
      {!!registry?.problems.length && <p className="muted" tabIndex={0} data-tip={registry.problems.join('\n')}>Пропущено записей: {registry.problems.length}</p>}
    </Disclosure>
  </section>
}

/** One line of the task; unfolded: the whole text (scrolls past ~40vh) and «К началу». Shared with the chat's bar. */
export function TaskFold({ head, full, onTop, open: controlled, onToggle, overview }: { head: string; full: string; onTop: () => void; open?: boolean; onToggle?: (open: boolean) => void; overview?: boolean }) {
  const [own, setOwn] = useState(false)
  const open = controlled ?? own
  const toggle = () => { setOwn(!open); onToggle?.(!open) }
  return (
    <div className="task-fold" data-open={open || undefined}>
      <button type="button" className="task-fold-head" aria-expanded={open} onClick={toggle} data-tip={overview ? undefined : open ? 'Свернуть' : 'Показать задачу целиком'}>
        <ChevronRight className="chev" aria-hidden />
        <span className="ellipsis">{head}</span>
      </button>
      {open && (
        <div className="task-fold-body">
          <div className="task-fold-text"><Markdown text={full || head} /></div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onTop}>К началу</button>
        </div>
      )}
    </div>
  )
}

/** A helper: state, model, time, where it worked; its report (or last answer) folds out under it; the title opens it. */
export function SubRow({ n, home, compact = false }: { n: TreeNode; home: string; compact?: boolean }) {
  const s = n.s
  const plan = useStore(st => workerPlan(s, st.sessions))
  const name = workerName(s, plan)
  const line = useStateLine(s)
  const now = useNow()
  const [open, setOpen] = useState(false)
  const summary = s.report?.summary?.trim()
  // its transcript is fetched only when the row is unfolded and it has no report
  const messages = useStore(st => open && !summary ? st.messages[s.id] : undefined)
  const fold = () => { if (!open && !summary) ensureMessages(s.id); setOpen(!open) }
  const place = s.worktreePath || s.cwd
  const end = s.status === 'running' ? now : s.finishedAt ?? s.report?.at ?? s.lastActivityAt
  const status = answerWaitLabel(s) || (compact && workerGroup(s, sessionVisualState(s)) !== 'run' ? '' : line)
  const model = s.cliModel ?? s.model
  const result = summary || (messages && workerResult(s, messages))
  const role = s.virtual ? builtInLabel(s) : s.ephemeral ? 'субагент' : s.role !== 'solo' ? ROLE[s.role] : null
  const duplicate = useStore(st => duplicateChatLabels(st.sessions).get(s.id))
  const label = duplicate ?? (plan ? name.primary : compact ? subTitle(s.title)?.[1] ?? s.title : s.title)
  return (
    // archived (a settled one-off helper leaves the sidebar): still here, muted, its chat opens read-only
    <div className="ov-sub" data-archived={s.archived || undefined} style={{ '--depth': compact ? 0 : n.depth } as CSSProperties}>
      <div className="ov-sub-row">
        <button type="button" className="ov-fold" aria-expanded={open} aria-label={`${open ? 'Скрыть' : 'Показать'} отчёт: ${label}`} onClick={fold}><ChevronRight className="chev" aria-hidden /></button>
        <StatusIcon session={s} />
        <button type="button" className="ov-sub-title ellipsis" onClick={() => openSession(s.id)}
          data-tip={s.virtual ? [role, 'Только чтение', name.details].join(' · ') : name.details}>
          {(!compact || s.virtual) && role && <span className="role-tag">{role}</span>}{label}{!compact && s.archived && <span className="muted"> · в архиве</span>}
        </button>
        <span className="muted num nowrap">{status || dur(Math.max(0, end - s.createdAt))}{compact && s.archived && ' · в архиве'}</span>
      </div>
      {open && (
        <div className="ov-sub-body">
          <div className="ov-meta muted">
            {model && <span className="mono">{model}</span>}
            {status && <span className="num">{dur(Math.max(0, end - s.createdAt))}</span>}
            {normPath(place) !== home && <button type="button" className="link-file mono" onClick={() => openWorktree(place)} data-tip={place}>{basename(place)}</button>}
            {s.branch && <Branch name={s.branch} />}
            <span className="grow" />
            {!compact && <button type="button" className="link-file" onClick={() => openSession(s.id)}>Открыть чат</button>}
          </div>
          {result ? <div className="ov-report"><Markdown text={result} /></div> : <p className="muted">{messages ? 'Отчёта пока нет.' : 'Загружаем историю…'}</p>}
        </div>
      )}
    </div>
  )
}

function WorkSummary({ session, work }: { session: Session; work: ReturnType<typeof useRelatedWorktrees> }) {
  const { here, list: trees, workspaces, seen } = work
  const refreshed = useGit(session.cwd)
  const rows = new Map(trees.map((tree) => [normPath(tree.path), tree]))
  for (const p of places(here)) {
    const key = normPath(p.path)
    const project = workspaces.find((w) => normPath(w.path) === key)
    if (!rows.has(key) && (project ? project.isGit : p.branch)) rows.set(key, { ...p, repo: project?.name })
  }
  for (const project of seen) {
    const key = normPath(project.path)
    if (!rows.has(key)) rows.set(key, { path: project.path, branch: project.branch ?? null, repo: project.name })
  }
  const list = [...rows.values()]
  const counts = new Map<string, number>()
  for (const tree of list) if (tree.repo) counts.set(tree.repo, (counts.get(tree.repo) ?? 0) + 1)
  const revision = here.map((s) => `${s.id}:${s.status}:${s.finishedAt ?? ''}`).join(',')
  if (!list.length) return null
  return <section className="wpanel-section ov-repos">
    <Disclosure summary={<><strong>Рабочие деревья</strong><span className="muted num">{list.length}</span></>}>
      <ScrollList items={list} size={8}
        search={list.length > 8 ? { label: 'Репозиторий, ветка или путь', text: (w) => `${w.repo ?? ''} ${w.branch ?? ''} ${w.path}` } : undefined}
        render={(tree) => <TreeChanges key={tree.path} path={tree.path} name={tree.repo ?? basename(tree.path)} branch={tree.branch}
          twins={!!tree.repo && (counts.get(tree.repo) ?? 0) > 1} revision={revision} refreshed={refreshed} />}
      />
    </Disclosure>
  </section>
}

function TreeChanges({ path, name, branch, revision, refreshed, twins }: {
  refreshed: ReturnType<typeof useGit>; path: string; name: string; branch: string | null; revision: string; twins: boolean
}) {
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    let live = true
    setError(false)
    api<GitStatus>('GET', `/git/status${qs({ cwd: path })}`).then((result) => { if (live) setStatus(result) }, () => { if (live) setError(true) })
    return () => { live = false }
  }, [path, revision, refreshed])
  const files = useMemo(() => status?.files.filter((f) => !f.service) ?? [], [status])
  const ref = status ? status.branch : branch
  return <Disclosure className="ov-repo"
    label={`${name}, ${ref ?? 'ветка не указана'}, ${error ? 'Git недоступен' : status ? `изменено ${files.length}` : 'чтение Git'}`}
    tip={[path, ref].filter(Boolean).join('\n')}
    summary={<>
      <span className="ov-repo-name">
        <strong className="ellipsis">{name}</strong>
        <span className="ov-repo-ref">
          {twins && <span className="mono ellipsis">{basename(path)}</span>}
          <Branch name={ref} />
        </span>
      </span>
      <span className="ov-git-count muted num">{error ? 'Ошибка Git' : status ? files.length ? `Изменено ${files.length}` : 'Чисто' : '…'}</span>
    </>}
    actions={<button type="button" className="icon-btn icon-btn-sm ov-go" aria-label={`Перейти к изменениям в ${path}`}
      data-tip={`Перейти к изменениям\n${path}`} onClick={() => { openWorktreeOverview(path); showPanel('changes') }}><ArrowRight /></button>}>
    {error ? <p className="muted">Не удалось прочитать состояние Git.</p> : !status ? <Skeleton rows={1} label="Чтение Git…" />
      : files.length ? <ScrollList items={files} search={{ label: 'Имя или путь файла', text: (f) => `${path}/${f.path}` }} render={(f) => (
        <button type="button" key={f.path} className="ov-row" onClick={() => void openChatFileDiff(path, f.path)} data-tip={`${path}/${f.path}`}>
          <span className="gs" data-s={f.status} aria-hidden>{gsLetter(f.status)}</span><FileLabel file={f.path} />
        </button>
      )} /> : <p className="muted">Нет изменений для коммита.</p>}
    {!error && status && status.files.length > files.length && <p className="muted">Исключено из коммита: {status.files.length - files.length}.</p>}
  </Disclosure>
}

function FileLabel({ file }: { file: string }) {
  const { name, dir } = splitPath(file)
  const parts = dir.split('/')
  const tail = parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : dir
  return <span className="ov-file-label">
    <strong className="ellipsis">{name}</strong>
    {tail && <span className="muted ov-path-tail"><bdi dir="ltr">{tail}</bdi></span>}
  </span>
}

const PREVIEW_ROWS = 6

type RecordedFile = { file: string; path: string; added: number; removed: number; edits: (RecordedEditRef & { tool: NonNullable<Message['tool']> })[] }

function FileHistory({ entry, cwd }: { entry: RecordedFile; cwd: string }) {
  const { file, path, edits, added, removed } = entry
  const [open, setOpen] = useState(false)
  const lines = useMemo(() => open ? edits.flatMap(({ tool }) => chatDiff(tool)?.lines ?? []) : [], [edits, open])
  const count = `${lines.length} ${plural(lines.length, 'строка', 'строки', 'строк')}`
  return <div className="ov-history-file" data-open={open}>
    <div className="ov-history-row">
      <button type="button" className="ov-fold" aria-label={`Превью правки: ${file}`} aria-expanded={open} data-tip={path} onClick={() => setOpen(!open)}>
        <ChevronRight className="chev" aria-hidden />
      </button>
      <button type="button" className="ov-history-name" aria-label={`Открыть файл: ${file}`} data-tip={path} onClick={() => void openChatFile(cwd, path)}>
        <FileLabel file={file} />
      </button>
      {(added > 0 || removed > 0) && <span className="diff-stat num">
        {added > 0 && <span className="add">+{added}</span>}
        {added > 0 && removed > 0 && ' '}
        {removed > 0 && <span className="del">−{removed}</span>}
      </span>}
    </div>
    {open && <div className="ov-history-preview">
      {lines.length ? <DiffLines lines={lines.slice(0, PREVIEW_ROWS)} numbers={false} label={file} />
        : <span className="muted">Превью недоступно.</span>}
      {lines.length > 0 && <div className="ov-history-more">
        <span className="muted num">{lines.length > PREVIEW_ROWS ? `${PREVIEW_ROWS} из ${count}` : count}</span>
        <button type="button" className="link-file" onClick={() => void openRecordedFileDiff(cwd, path, edits.map(({ sessionId, messageId }) => ({ sessionId, messageId })))}>
          Дифф на момент правки
        </button>
      </div>}
    </div>}
  </div>
}

export function Changes({ list, cwd, sessions, standalone = false }: { list: Message[]; cwd: string; sessions?: Session[]; standalone?: boolean }) {
  const files = useMemo(() => {
    const map = new Map<string, RecordedFile>()
    const dirs = new Map(sessions?.map((s) => [s.id, s.cwd]))
    const root = normPath(cwd)
    for (const m of list) {
      const local = localEdit(m)
      if (!local || !m.tool) continue
      const { file: name, edit } = local
      const absolute = /^(?:[A-Za-z]:|[\\/])/.test(name) ? name : `${dirs.get(m.sessionId) ?? cwd}/${name}`
      const key = normPath(absolute)
      const file = key.startsWith(`${root}/`) ? absolute.slice(cwd.replace(/[\\/]+$/, '').length + 1) : absolute
      const entry = map.get(key) ?? { file, path: absolute, added: 0, removed: 0, edits: [] }
      entry.added += edit?.added ?? 0
      entry.removed += edit?.removed ?? 0
      entry.edits.push({ tool: m.tool, sessionId: m.sessionId, messageId: m.id })
      map.set(key, entry)
    }
    return [...map.values()]
  }, [list, cwd, sessions])
  if (!files.length) return standalone ? <div className="wpanel-empty">В чате пока нет правок файлов.</div> : null
  return <section className="wpanel-section ov-history">
    <Disclosure defaultOpen={standalone || files.length <= 5} summary={<><strong>Правки чата</strong><span className="muted num">{files.length}</span></>}>
      <ScrollList items={files} search={files.length > 5 ? { label: 'Имя или путь файла', text: (f) => f.path } : undefined}
        render={(f) => <FileHistory key={f.path} entry={f} cwd={cwd} />} />
    </Disclosure>
  </section>
}

const EVENT_ICON: Record<ChatEvent['kind'], typeof User> = {
  user: User, harness: Workflow, agent: MessageSquare, error: TriangleAlert, question: CircleHelp, permission: ShieldAlert,
  git: GitCommitHorizontal, 'sub-start': Bot, 'sub-end': Bot,
}
const HHMM = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }) // one formatter, not one per event
const hhmm = (at: number) => HHMM.format(at)

function Timeline({ list, kids, sessionId, sessions }: { list: Message[]; kids: Session[]; sessionId: string; sessions: Session[] }) {
  const events = useMemo(() => timeline(list, kids).reverse(), [list, kids])
  const who = (e: ChatEvent) => {
    switch (e.kind) {
      case 'user': return 'Вы'
      case 'harness': return 'Harness'
      case 'agent': return sessions.find((x) => x.id === e.from)?.title ?? 'Агент'
      case 'error': return 'Ошибка'
      case 'question': return 'Вопрос'
      case 'permission': return 'Разрешение'
      case 'git': return 'Git'
      case 'sub-start': return 'Запущен'
      case 'sub-end': {
        const s = kids.find((x) => x.id === e.sessionId)
        return s && bucket(sessionVisualState(s), s.report) === 'fail' ? 'Ошибка' : 'Закончил'
      }
    }
  }
  if (!events.length) return null
  return (
    <section className="wpanel-section ov-timeline">
      <Disclosure defaultOpen={events.length <= 8 && !kids.length} summary={<><strong>Хронология</strong><span className="muted num">{events.length}</span></>}>
        <ScrollList items={events} search={events.length > 8 ? { label: 'Поиск по событиям', text: (e) => `${who(e)} ${e.text} ${hhmm(e.at)}` } : undefined}
          render={(e) => <TimelineRow key={e.key} e={e} who={who(e)} sessionId={sessionId} />} />
      </Disclosure>
    </section>
  )
}

// the panel redraws on every event of every agent; an event already listed has nothing new to draw
const TimelineRow = memo(function TimelineRow({ e, who, sessionId }: { e: ChatEvent; who: string; sessionId: string }) {
  const Icon = EVENT_ICON[e.kind]
  const go = () => (e.messageId ? gotoMessage(sessionId, e.messageId) : e.sessionId && openSession(e.sessionId))
  return (
      <button type="button" className="ov-event" data-k={e.kind} onClick={go} data-tip={`${fullTime(e.at)} · ${who}${e.text ? `\n${e.text}` : ''}`}>
        <span className="muted num">{hhmm(e.at)}</span>
        <Icon aria-hidden />
        <span className="ellipsis"><strong>{who}</strong>{e.text && <span className="muted"> · {e.text}</span>}</span>
      </button>
  )
}, (p, n) => p.who === n.who && p.sessionId === n.sessionId && p.e.key === n.e.key && p.e.kind === n.e.kind && p.e.at === n.e.at &&
  p.e.text === n.e.text && p.e.messageId === n.e.messageId && p.e.sessionId === n.e.sessionId) // events are rebuilt on each change: compare what is drawn
