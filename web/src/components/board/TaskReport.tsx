import { useRef, useState } from 'react'
import { api } from '../../api'
import { getState, openDialog, openSession, setState, toast, upsert, useFeature, useStore } from '../../store'
import { fullTime, statusLabel } from '../../lib/format'
import { runAction, useActionJob } from '../../lib/jobs'
import { safeToolText } from '../../lib/toolRun'
import type { Session, Task } from '../../types'
import { Markdown } from '../Markdown'
import { Button } from '../ui'
import { ReworkPopover } from './Rework'
import { taskReports, type Report } from './taskReportData'
import './TaskReport.css'

function ReportBody({ report, historical }: { report: Report; historical?: boolean }) {
  const sessionId = useStore(s => s.sessions.find(x => x.id === report.sessionId)?.id)
  return <>
    <div className="report-meta">
      {!historical && <time>{fullTime(report.at)}</time>}
      {sessionId && <button type="button" className="link" onClick={() => openSession(sessionId)}>Открыть чат</button>}
    </div>
    {report.notes && <details><summary>Что просили доработать</summary><p>{safeToolText(report.notes)}</p></details>}
    <div className="report-summary md-preview" tabIndex={0} role="region" aria-label="Текст отчёта">
      <Markdown text={safeToolText(report.summary) || 'Агент не приложил описание результата.'} />
    </div>
    {report.evidence.map((entry, i) => <div key={i}>
      <strong>{entry.text}</strong>
      {Array.isArray(entry.data?.results) && entry.data.results.map((result, j) =>
        result && typeof result.command === 'string' && <div key={j} className="report-check">
          <span>{result.ok ? 'Пройдена' : 'Не пройдена'}</span>
          <code>{safeToolText(result.command)}</code>
          {typeof result.code === 'number' && <span>Код {result.code}</span>}
        </div>)}
    </div>)}
  </>
}

export function TaskReport({ task, session, rework = true }: { task: Task; session?: Session; rework?: boolean }) {
  const { current, previous, canAccept } = taskReports(task, session)
  const [editing, setEditing] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const enabled = useFeature('rework')
  const connected = useStore(s => s.conn === 'open')
  const board = useStore(s => s.settings?.board)
  const key = 'move-task:' + task.id
  const job = useActionJob(key)
  const sending = useActionJob('rework:' + task.id)
  const noReport = !current && task.agentState === 'done' && task.status !== 'done'
  if (!current && !previous.length && !noReport) return null
  const accept = () => openDialog({
    kind: 'confirm', title: 'Принять результат?', ok: 'Принять результат',
    text: 'Задача «' + task.title + '» перейдёт в колонку «' + statusLabel('done', board) + '». ' +
      (task.externalId ? 'Статус в трекере не изменится. ' : '') + 'Коммит и публикация не запускаются.',
    onConfirm: () => void runAction(key, 'Принимаем результат', async () => {
      const state = getState()
      const latest = state.tasks.find(t => t.id === task.id)
      const fresh = latest && taskReports(latest, state.sessions.find(s => s.id === latest.assigneeSessionId))
      if (!current?.sessionId || !fresh?.canAccept || fresh.current?.at !== current.at || fresh.current?.summary !== current.summary ||
          fresh.current?.sessionId !== current?.sessionId || state.jobs.some(j => j.actionKey === 'rework:' + task.id)) {
        throw new Error('Результат изменился. Проверьте последний отчёт.')
      }
      const saved = await api<Task>('POST', '/tasks/' + encodeURIComponent(task.id) + '/accept-report', {
        updatedAt: task.updatedAt, logLength: task.log.length, sessionId: current.sessionId, at: current.at, summary: current.summary,
      })
      setState(s => ({ tasks: upsert(s.tasks, saved) }))
      toast('Результат принят · ' + (task.externalId ?? task.id), 'ok')
    }, { confirmOutcome: true }),
  })
  return <section className="task-report" aria-label="Отчёт исполнителя">
    {noReport && <div>Нет отчёта о последней итерации. {session && <button className="link" type="button" onClick={() => openSession(session.id)}>Открыть чат</button>}</div>}
    {current && <>
      <h3>{current.failed ? 'Исполнитель сообщил об ошибке' : 'Отчёт исполнителя'}</h3>
      <ReportBody report={current} />
      {task.checks && <div>Проверка проекта · {{ running: 'идёт', failed: 'не пройдена', passed: 'пройдена', interrupted: 'прервана' }[task.checks.state]}</div>}
      {task.review && <div>Ревью · {{ reviewing: 'идёт', approved: 'одобрено', changes_requested: 'есть замечания', review_stopped: 'остановлено' }[task.review.state]}
        {task.review.findings && <p>{safeToolText(task.review.findings)}</p>}</div>}
      {!current.evidence.length && !task.checks && !task.review && <small className="muted">Отдельных результатов проверок в журнале нет.</small>}
      {task.status !== 'done' && <div className="report-actions">
        {canAccept && <Button size="sm" variant="primary" busy={!!job && !job.error} disabled={!connected || !!job || !!sending} onClick={accept}>Принять результат</Button>}
        {rework && enabled && session && session.status !== 'running' && <>
          <Button size="sm" ref={anchor} disabled={!connected || !!job || !!sending} onClick={() => setEditing(true)}>Доработать</Button>
          {editing && <ReworkPopover anchor={anchor} task={task} open onClose={() => setEditing(false)} />}
        </>}
      </div>}
    </>}
    {previous.length > 0 && <details>
      <summary>Предыдущие отчёты · {previous.length}</summary>
      {previous.map((report, i) => <details className="report-previous" key={report.at + ':' + i}>
        <summary>{fullTime(report.at)} · {report.failed ? 'Ошибка' : 'Отчёт'}</summary>
        <ReportBody report={report} historical />
      </details>)}
    </details>}
  </section>
}
