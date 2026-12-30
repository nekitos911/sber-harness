import { useMemo } from 'react'
import { ScrollList } from '../components/ScrollList'
import { useHistoryCutoff, useSbPrefs } from '../components/WorkspaceParams'
import { duplicateChatLabels, projectLabels } from '../lib/workContext'
import { HistoryList } from '../components/HistoryList'
import { Copy, FolderOpen, FolderTree, GitBranch, GitCompareArrows, MessageSquarePlus, SquareTerminal } from 'lucide-react'
import { openSession, openTask, sessionWorktree, showPanel, useFeature, useStore, wtKey } from '../store'
import { basename, relTime, shortHash, statusLabel } from '../lib/format'
import { newChat, newTerminal, sessionActionKey, workspaceFor } from '../lib/actions'
import { useActionJob } from '../lib/jobs'
import { useGit } from '../lib/git'
import { useNow } from '../lib/useNow'
import { listedChat, questionsForMe, waitsForMe } from '../lib/pending'
import { chatDisplayTitle } from '../lib/overview'
import { StatusIcon, statusText } from '../components/bits'
import { copy, openFolder } from '../components/WorktreeMenu'
import { Button, Disclosure, IconButton } from '../components/ui'
import '../styles/worktree-home.css'

/** A worktree with no open tabs: what lives here and the quick ways to start. */
export function WorktreeHome({ cwd }: { cwd: string }) {
  const sessions = useStore((s) => s.sessions)
  const agents = useStore((s) => s.agents)
  const tasks = useStore((s) => s.tasks)
  const workspaces = useStore((s) => s.workspaces)
  const { projectNames } = useSbPrefs()
  const names = useMemo(() => projectLabels(workspaces, projectNames), [workspaces, projectNames])
  const duplicates = useMemo(() => duplicateChatLabels(sessions), [sessions])
  const worktrees = useStore((s) => s.worktrees)
  const git = useGit(cwd)
  const now = useNow()
  const openOn = useFeature('open')
  const historyOn = useFeature('cli-history')

  const p = wtKey(cwd)
  const wsId = workspaceFor(cwd)
  const ws = workspaces.find((w) => w.id === wsId)
  const wt = wsId ? worktrees[wsId]?.find((w) => wtKey(w.path) === p) : undefined
  const main = wt?.main ?? (!!ws && wtKey(ws.path) === p)
  const branch = git?.status ? git.status.branch : wt?.branch
  const createdFrom = wt?.meta?.createdFrom
  const changed = git?.status?.files.filter((f) => !f.service).length ?? 0

  const here = useMemo(() => {
    const paths = Object.values(worktrees).flatMap((list) => list.filter((w) => !w.orphan).map((w) => w.path))
    return sessions.filter((s) => wtKey(sessionWorktree(s, paths)) === wtKey(cwd))
  }, [sessions, worktrees, cwd])
  const linked = useMemo(() => {
    const ids = new Set(here.map((s) => s.id))
    const keyIn = (t: (typeof tasks)[number]) => !!branch && !!t.externalId && new RegExp(`(^|[^A-Za-z0-9])${t.externalId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9])`, 'i').test(branch)
    return tasks.filter((t) => (t.assigneeSessionId && ids.has(t.assigneeSessionId)) || (!!branch && t.branch === branch && (!wsId || t.workspaceId === wsId)) || (t.worktrees ?? []).some((w) => wtKey(w.path) === p) || keyIn(t))
  }, [tasks, here, branch, wsId, p])

  // chats that work in this worktree from elsewhere (a task started in the projects folder makes its worktree itself)
  const elsewhere = useMemo(() => {
    const ids = new Set(here.map((s) => s.id))
    const mine = tasks.filter((t) => (t.worktrees ?? []).some((w) => wtKey(w.path) === p))
    const bySession = new Map(sessions.map((s) => [s.id, s]))
    const by = new Set<string>()
    for (const related of [...mine.map((t) => t.assigneeSessionId), wt?.meta?.createdBySession]) {
      for (let id = related; id && !by.has(id); id = bySession.get(id)?.parentId) by.add(id)
    }
    return sessions.filter((s) => !ids.has(s.id) && !s.archived && s.kind === 'chat' && !s.virtual
      && (by.has(s.id) || mine.some((t) => t.id === s.taskId) || (s.includeDirs ?? []).some((d) => wtKey(d) === p)))
  }, [sessions, tasks, here, p, wt])

  const where = { cwd, workspaceId: wsId }
  const chatJob = useActionJob(sessionActionKey('chat', where))
  const terminalJob = useActionJob(sessionActionKey('terminal', where))
  const rows = useMemo(() => {
    const byTask = new Map(linked.map(t => [t.id, t]))
    const agentNames = new Map(agents.map(a => [a.id, a.label]))
    const outside = new Set(elsewhere.map(s => s.id))
    return [...here, ...elsewhere]
      .filter(s => !s.continuityRootId && (listedChat(s) || (s.kind === 'terminal' && !s.archived && !s.system)))
      .map(s => {
        const terminal = s.kind === 'terminal'
        const rank = waitsForMe(s) || questionsForMe(s) ? 0
          : s.status === 'running' || s.executionQueued || s.startWait || s.bgShells?.length ? 1 : 2
        const task = byTask.get(s.taskId ?? '')
        const label = s.title?.trim()
        const autoTitle = !label || label === s.agent || label === agentNames.get(s.agent)
        const fallback = terminal ? 'Терминал' : task?.title || 'Чат без названия'
        const title = (autoTitle ? fallback : chatDisplayTitle(label, task)) + (duplicates.get(s.id)?.slice(s.title.length) ?? '')
        return { s, title, rank, terminal, outside: outside.has(s.id), status: statusText(s) }
      })
      .sort((a, b) => a.rank - b.rank || b.s.lastActivityAt - a.s.lastActivityAt)
  }, [here, elsewhere, linked, agents, duplicates])
  const visibleIds = useMemo(() => new Set(rows.map(({ s }) => s.id)), [rows])
  const cutoff = useHistoryCutoff()
  const origin = !main && !wt?.orphan && createdFrom
  const name = names.get(wsId ?? '') ?? basename(cwd)

  return (
    <div className="wt-home" key={p}>
      <header className="wt-home-head">
        <div className="wt-home-title">
          <h1>{name}</h1>
          {branch && <span className="wt-home-branch mono" data-tip={branch}>
            <GitBranch aria-hidden /><span className="ellipsis">{branch}</span>
          </span>}
        </div>
        <Button variant="primary" icon={<MessageSquarePlus />} busy={!!chatJob && !chatJob.error}
          disabled={!!chatJob} onClick={() => void newChat(where)}>Новый чат</Button>
        <div className="wt-home-location">
          <button type="button" className="wt-home-path mono" aria-label={`Копировать путь ${cwd}`}
            data-tip={`Копировать путь\n${cwd}`} onClick={() => copy(cwd, 'путь')}>
            <span className="ellipsis">{cwd}</span><Copy aria-hidden />
          </button>
          {openOn && <IconButton size="sm" label="Открыть в проводнике" icon={<FolderOpen />} onClick={() => openFolder(cwd)} />}
        </div>
        {origin && <p className="wt-home-origin">Создано из <code>{origin.ref.replace(/^refs\/(heads|remotes|tags)\//, '')}</code>
          {' · '}<code tabIndex={0} data-tip={origin.commit}>{shortHash(origin.commit)}</code></p>}
        <div className="wt-home-actions">
          <Button size="sm" variant="ghost" icon={<SquareTerminal />} disabled={!!terminalJob}
            busy={!!terminalJob && !terminalJob.error} onClick={() => void newTerminal(where)}>Терминал</Button>
          <Button size="sm" variant="ghost" icon={<FolderTree />} onClick={() => showPanel('files')}>Файлы</Button>
          <Button size="sm" variant="ghost" icon={<GitCompareArrows />} onClick={() => showPanel('changes')}>
            Изменения{changed > 0 && <span className="num">{changed}</span>}
          </Button>
        </div>
      </header>

      <section className="wt-home-section">
        <h2>Чаты и терминалы <span className="num">{rows.length}</span></h2>
        {rows.length ? <ScrollList items={rows} older={({ rank, s, terminal }) => rank === 2 && s.lastActivityAt < cutoff &&
          !s.waitingFor && !s.pinnedAt && !s.interrupted && !s.openQuestionCount && !s.queued &&
          (terminal ? s.status === 'exited' : s.status === 'done' || s.status === 'idle' || s.status === 'stopped')}
          search={rows.length > 12 ? { label: 'Поиск по чатам и терминалам', text: r => `${r.title} ${r.status} ${r.s.cwd}` } : undefined}
          render={({ s, title, terminal, outside, status }) => (
            <button type="button" key={s.id} className="wt-home-row" onClick={() => openSession(s.id)}
              data-tip={outside ? `${title}\nЧат из папки ${s.cwd}` : title} data-tip-trunc={outside ? undefined : true}>
              {terminal ? <SquareTerminal className="st" aria-label="Терминал" /> : <span aria-hidden><StatusIcon session={s} /></span>}
              <span className="wt-home-subject">
                <span className="ellipsis">{title}</span>
                {outside && <span className="wt-home-source ellipsis">Из {basename(s.cwd)}</span>}
              </span>
              <span className="wt-home-state">{status}</span>
              <span className="wt-home-time num">{relTime(s.lastActivityAt, now)}</span>
            </button>
          )} /> : <p className="wt-home-empty">В этой папке пока нет чатов и терминалов.</p>}
      </section>

      {linked.length > 0 && <section className="wt-home-section">
        <h2>Задачи <span className="num">{linked.length}</span></h2>
        <ScrollList items={linked} older={t => t.status === 'done' && t.updatedAt < cutoff}
          search={linked.length > 12 ? { label: 'Поиск по задачам', text: t => `${t.externalId ?? t.id} ${t.title}` } : undefined}
          render={t => (
            <button type="button" key={t.id} className="wt-home-row wt-home-task" onClick={() => openTask(t.id)}
              data-tip={`${t.externalId ?? t.id} · ${t.title}`}>
              <span className="mono ellipsis">{t.externalId ?? t.id}</span>
              <span className="wt-home-subject ellipsis">{t.title}</span>
              <span className="wt-home-state">{statusLabel(t.status)}</span>
            </button>
          )} />
      </section>}

      {historyOn && <Disclosure className="wt-home-history" summary="История GigaCode">
        <HistoryList cwd={cwd} excludeSessions={visibleIds} />
      </Disclosure>}
    </div>
  )
}
