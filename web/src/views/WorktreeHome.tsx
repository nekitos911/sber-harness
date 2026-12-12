import { useMemo } from 'react'
import { HistoryList } from '../components/HistoryList'
import { ClipboardCopy, Ellipsis, FolderOpen, FolderTree, GitBranch, GitCompareArrows, House, MessageSquare, MessageSquarePlus, SquareTerminal } from 'lucide-react'
import { openSession, openTask, sessionWorktree, showPanel, useFeature, useStore, wtKey } from '../store'
import { basename, relTime, shortHash, statusLabel } from '../lib/format'
import { newChat, newTerminal, workspaceFor } from '../lib/actions'
import { useGit } from '../lib/git'
import { useNow } from '../lib/useNow'
import { listedChat, taskAttentionLabel, waitsForMe } from '../lib/pending'
import { chatDisplayTitle } from '../lib/overview'
import { StatusIcon, statusText } from '../components/bits'
import { copy, openFolder } from '../components/WorktreeMenu'
import { Button, Disclosure, MenuButton } from '../components/ui'

/** A worktree with no open tabs: what lives here and the quick ways to start. */
export function WorktreeHome({ cwd }: { cwd: string }) {
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  const workspaces = useStore((s) => s.workspaces)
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
  const branch = git?.status?.branch ?? wt?.branch ?? null
  const createdFrom = wt?.meta?.createdFrom
  const changed = git?.status?.files.filter((f) => !f.service).length ?? 0

  const here = useMemo(() => {
    const paths = Object.values(worktrees).flatMap((list) => list.filter((w) => !w.orphan).map((w) => w.path))
    return sessions.filter((s) => wtKey(sessionWorktree(s, paths)) === wtKey(cwd)).sort((a, b) => b.createdAt - a.createdAt)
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
      .sort((x, y) => y.createdAt - x.createdAt)
  }, [sessions, tasks, here, p, wt])

  const where = { cwd, workspaceId: wsId }
  const rank = (s: (typeof sessions)[number]) => waitsForMe(s) ? 0
    : s.status === 'running' ? 1 : s.interrupted || s.status === 'error' ? 2 : 3
  const next = [...here, ...elsewhere].filter((s) => listedChat(s) && (s.lastActivityAt > s.createdAt || rank(s) < 3))
    .sort((a, b) => rank(a) - rank(b) || b.lastActivityAt - a.lastActivityAt)[0]
  const nextTitle = next ? chatDisplayTitle(next.title || next.id, linked.find((t) => t.id === next.taskId)) : ''
  const outside = next && elsewhere.some((s) => s.id === next.id)

  return (
    <div className="wt-home">
      <header className="wt-home-head">
        {main ? <House aria-hidden /> : <GitBranch aria-hidden />}
        <div>
          <h1>{ws?.name ?? basename(cwd)}</h1>
          {branch && <p className="wt-home-branch mono ellipsis" data-tip={branch}><GitBranch aria-hidden /><span className="ellipsis">{branch}</span></p>}
        </div>
      </header>

      {next && <p className="wt-home-next" data-tip={nextTitle}>
        <strong className="ellipsis">{nextTitle}</strong>
        <span className="muted">{outside ? (next.role === 'coordinator' ? 'Координатор в общей папке' : 'Чат в другой папке') : statusText(next)}</span>
      </p>}
      <div className="wt-home-actions">
        <Button variant="primary" icon={next ? <MessageSquare /> : <MessageSquarePlus />} onClick={() => next ? openSession(next.id) : void newChat(where)}>
          {next && waitsForMe(next) ? taskAttentionLabel(next) : next ? 'Продолжить работу' : 'Новый чат'}
        </Button>
        <Button variant="ghost" icon={<GitCompareArrows />} onClick={() => showPanel('changes')}>
          Изменения{changed > 0 && <span className="count num">{changed}</span>}
        </Button>
        <Button variant="ghost" icon={<FolderTree />} onClick={() => showPanel('files')}>Файлы</Button>
        <Button variant="ghost" icon={<SquareTerminal />} onClick={() => void newTerminal(where)}>Терминал</Button>
        <MenuButton label="Действия с рабочей папкой" icon={<Ellipsis />} align="right" items={[
          ...(next ? [{ label: 'Начать новый чат', icon: <MessageSquarePlus />, onSelect: () => void newChat(where) }] : []),
          ...(openOn ? [{ label: 'Открыть в проводнике', icon: <FolderOpen />, onSelect: () => openFolder(cwd) }] : []),
          { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => copy(cwd, 'путь') },
        ]} />
      </div>

      {elsewhere.length > 0 && (
        <section className="wt-home-section">
          <h2>Работа из других папок</h2>
          <ul>
            {elsewhere.map((s) => (
              <li key={s.id}>
                <button type="button" className="wt-home-row" onClick={() => openSession(s.id)} data-tip={`Работает с этим деревом из ${s.cwd}`}>
                  <StatusIcon session={s} />
                  <span className="ellipsis grow">{s.title || s.id}</span>
                  <span className="muted wt-home-row-meta">{s.role === 'coordinator' ? 'координатор' : basename(s.cwd)}</span>
                  <span className="muted num">{relTime(s.lastActivityAt, now)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {here.length > 0 && (
        <section className="wt-home-section">
          <Disclosure defaultOpen={here.length <= 5} summary={<h2>Чаты и терминалы <span className="num">{here.length}</span></h2>}>
            <ul>
              {here.map((s) => (
                <li key={s.id}>
                  <button type="button" className="wt-home-row" onClick={() => openSession(s.id)}>
                    {s.kind === 'terminal' ? <SquareTerminal className="st" aria-label="терминал" /> : <StatusIcon session={s} />}
                    <span className="ellipsis grow">{s.title || s.id}</span>
                    <span className="mono muted wt-home-row-meta">{s.kind === 'terminal' ? 'shell' : s.model ?? s.agent}</span>
                    <span className="muted num">{relTime(s.lastActivityAt, now)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Disclosure>
        </section>
      )}


      {linked.length > 0 && (
        <section className="wt-home-section">
          <h2>Задачи</h2>
          <ul>
            {linked.map((t) => (
              <li key={t.id}>
                <button type="button" className="wt-home-row" onClick={() => openTask(t.id)}>
                  <span className="mono muted">{t.externalId ?? t.id}</span>
                  <span className="ellipsis grow">{t.title}</span>
                  <span className="muted">{statusLabel(t.status)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="wt-home-section wt-home-details">
        <Disclosure summary={<h2>Путь к папке</h2>}>
          <div className="wt-home-path mono">{cwd}</div>
        </Disclosure>
        {wt && !main && !wt.orphan && <Disclosure summary={<h2>Исходная точка рабочего дерева</h2>}>
          <div className="wt-home-path">
            {createdFrom ? <>
              <code>{createdFrom.ref.replace(/^refs\/(heads|remotes|tags)\//, '')}</code>
              {' · '}<code tabIndex={0} data-tip={createdFrom.commit}>{shortHash(createdFrom.commit)}</code>
            </> : 'Исходная ветка не записана.'}
          </div>
        </Disclosure>}
        {historyOn && <Disclosure summary={<h2>История GigaCode</h2>}><HistoryList cwd={cwd} /></Disclosure>}
      </section>

      {here.length === 0 && linked.length === 0 && elsewhere.length === 0 && (
        <p className="muted wt-home-note">В этой ветке пока нет переписки.</p>
      )}
    </div>
  )
}
