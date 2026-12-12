import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Bot, Check, Clock, Copy, Ellipsis, ExternalLink, FolderGit2, FileDiff as FileDiffIcon, GitMerge, MessageSquare, RefreshCw, X, XCircle } from 'lucide-react'
import { api, errorText, qs } from '../api'
import { parseDiff, type DiffFile } from '../lib/diff'
import { FileDiff } from './DiffView'
import { Markdown } from '../components/Markdown'
import { openDialog, openSession, openTask, openWorktree, useFeature, useStore, type Detail } from '../store'
import { changePrState, loadPrExact, prActionBlock, reloadPrsMine, type PrItem } from '../lib/prsMine'
import { latestPr, mergePrDetail, prIdentity, type PrDetail } from '../lib/prStateModel'
import { useVisibleRefresh } from '../lib/useVisibleRefresh'
import { ago, reviewKind } from '../lib/format'
import { copy } from '../components/WorktreeMenu'
import { useNow } from '../lib/useNow'
import { Skeleton } from '../components/bits'
import { PrGlyph } from '../components/PrChip'
import { DetailBar } from '../components/DetailPage'
import { Button, Disclosure, IconButton, MenuButton } from '../components/ui'
import { RefreshButton } from '../components/ui/RefreshButton'
import { newChat } from '../lib/actions'
import './pr-navigation.css'

// История навигации сохраняет тот же объект detail. Новое открытие PR создаёт другой.
const discussionPositions = new WeakMap<Detail, number>()

function commentFile(files: Map<string, DiffFile>, path: string) {
  const clean = path.replaceAll('\\', '/').replace(/^\.\//, '')
  return files.get(clean) ?? (/^[ab]\//.test(clean) ? files.get(clean.slice(2)) : undefined)
}

function commentRow(file: DiffFile, line: number) {
  // Сервис не передаёт сторону диффа. Сначала ищем строку новой версии.
  const index = file.lines.findIndex(row => row.new === line)
  return index < 0 ? file.lines.findIndex(row => row.old === line) : index
}

export const REVIEW_ICON = { approved: Check, changes: X, pending: Clock }
export const REVIEW_TIP = { approved: 'одобрил', changes: 'просит изменения', pending: 'ещё не ответил' }
export const reviewerStatusKnown = (status: unknown): status is string => typeof status === 'string' &&
  (reviewKind(status) !== 'pending' || /un.?approv|not.?approv|pending|waiting|не одобр/i.test(status))
export function pendingYourReview(it: PrItem, viewer: string | null | undefined) {
  return it.state === 'open' && !!viewer && it.reviewers.some((reviewer) =>
    typeof reviewer.name === 'string' && reviewer.name.toLowerCase() === viewer.toLowerCase() &&
    reviewerStatusKnown(reviewer.status) && reviewKind(reviewer.status) === 'pending')
}
const STATE_WORD = { open: 'Открыт', merged: 'Влит', declined: 'Закрыт' }

/** Where the PR stands, in one word: what to do next is seen without reading every reviewer chip. */
export function prStanding(it: PrItem): { k: 'conflict' | 'changes' | 'approved' | 'review' | 'none' | 'merged' | 'declined'; label: string } {
  if (it.state === 'merged' || it.state === 'declined') return { k: it.state, label: it.state === 'merged' ? 'Влит' : 'Закрыт' }
  const kinds = it.reviewers.map((r) => reviewKind(r.status))
  const ok = kinds.filter((k) => k === 'approved').length
  if (it.mergeable === false) return { k: 'conflict', label: 'Вливание недоступно' }
  if (kinds.includes('changes')) return { k: 'changes', label: 'Просят изменения' }
  if (!kinds.length) return { k: 'none', label: 'Без ревьюеров' }
  if (it.reviewers.some((r) => !reviewerStatusKnown(r.status))) return { k: 'none', label: 'Статусы ревью неполные' }
  if (ok === kinds.length) return { k: 'approved', label: 'Ревьюеры одобрили' }
  return { k: 'review', label: ok ? `Одобрен ${ok} из ${kinds.length}` : `Ждёт ревью · 0 из ${kinds.length}` }
}

/** Merge / close (confirmed: on the code host it cannot be taken back here); the lists re-read after. */
export function prAction(it: PrItem, action: 'merge' | 'decline') {
  const merge = action === 'merge'
  openDialog({
    kind: 'confirm', danger: !merge,
    title: merge ? `Влить PR #${it.index}?` : `Закрыть PR #${it.index} без вливания?`,
    text: `${it.title}\n${it.head} → ${it.base} (${it.repo})${merge ? '' : '\nВетка останется, PR можно будет создать заново.'}`,
    ok: merge ? 'Влить' : 'Закрыть PR',
    onConfirm: () => void changePrState(it, action),
  })
}

/** The work behind a PR in the harness: its agent's chat, else a worktree of its branch (none: null). */
export function usePrWork(it: PrItem) {
  const session = useStore((s) => (it.sessionId ? s.sessions.find((x) => x.id === it.sessionId && !x.archived) : undefined))
  const wt = useStore((s) => (it.workspaceId && it.head ? s.worktrees[it.workspaceId]?.find((w) => !w.main && w.branch === it.head) : undefined))
  return session ? { kind: 'chat' as const, tip: `${session.title}: открыть чат`, run: () => openSession(session.id) }
    : wt ? { kind: 'wt' as const, tip: `Открыть рабочее дерево ${wt.path}`, run: () => openWorktree(wt.path) }
      : null
}

/** One PR as a page over «Пулл-реквесты»: where it stands, its comments, its changes file by file; merge, reviewers, task on the right. */
export function PrPage({ pr, viewer }: { pr: PrItem; viewer?: string | null }) {
  const identity = prIdentity(pr)
  const exact = useStore((s) => s.prsExact[identity])
  const lists = useStore((s) => s.prsMine)
  const it = latestPr(pr, lists, exact)
  const now = useNow()
  const [snapshot, setD] = useState<{ identity: string; detail: PrDetail } | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(true)
  const d = snapshot?.identity === identity ? snapshot.detail : null
  const [attempt, setAttempt] = useState(0)
  const tabsId = useId()
  const entry = useStore(s => s.view.kind === 'screen' ? s.view.detail : undefined)
  const scroll = useRef<HTMLDivElement>(null)
  const restore = useRef(entry && discussionPositions.get(entry))
  const [tab, setTab] = useState<'talk' | 'files'>(() => entry && discussionPositions.has(entry) ? 'talk' : 'files')
  const [target, setTarget] = useState<{ file: DiffFile; row: number } | null>(null)
  const destination = useRef<HTMLDivElement>(null)
  const cwd = useStore((s) => s.workspaces.find((w) => w.id === it.workspaceId)?.path ?? '')
  const headCwd = useStore((s) => it.workspaceId && it.head
    ? s.worktrees[it.workspaceId]?.find((w) => w.branch === it.head)?.path : undefined)
  const task = useStore((s) => (it.taskId ? s.tasks.find((t) => t.id === it.taskId) : undefined))
  const connected = useStore((state) => state.conn === 'open')
  const exactOn = useFeature('pr-exact-status')
  const actionsOn = useFeature('pr-actions') && exactOn && !!it.workspaceId && it.state === 'open'
  const stateUnknown = exactOn && (!exact?.pr || !!exact.mutation || (!!exact.error && it.state === 'open'))
  const statusWord = !connected ? 'Статус не подтверждён' : exact?.mutation === 'pending' ? 'Операция выполняется'
    : exact?.checking && !exact.pr ? 'Проверяем статус…' : stateUnknown ? 'Статус не подтверждён' : STATE_WORD[it.state]
  const blocked = !connected ? 'Нет связи с сервером.' : prActionBlock(it, exact)
    ?? (stateUnknown ? 'Сначала обновите статус PR.' : null)
  useVisibleRefresh(exactOn && connected ? identity : null, () => { void loadPrExact(pr) })
  const work = usePrWork(it)
  useEffect(() => {
    let live = true
    setLoadingDetail(true)
    const save = (next: PrDetail) => {
      if (!live) return
      setD((old) => ({ identity, detail: mergePrDetail(old?.identity === identity ? old.detail : null, next) }))
      setLoadingDetail(false)
    }
    api<PrDetail>('GET', `/prs/detail${qs({ workspaceId: it.workspaceId ?? '', index: String(it.index), head: it.head, base: it.base })}`)
      .then(save, (e) => save({ diff: { error: errorText(e) }, comments: { error: errorText(e) } }))
    return () => { live = false }
  }, [identity, it.workspaceId, it.index, it.head, it.base, attempt])
  const refresh = () => { setAttempt((n) => n + 1); void loadPrExact(pr); reloadPrsMine() }
  const st = prStanding(it)
  const forYou = pendingYourReview(it, viewer)
  const ok = d
  const files: DiffFile[] = useMemo(() => d?.diff.text ? parseDiff(d.diff.text) : [], [d?.diff.text])
  const paths = useMemo(() => {
    const index = new Map(files.map(file => [file.path, file]))
    for (const file of files) if (file.oldPath && !index.has(file.oldPath)) index.set(file.oldPath, file)
    return index
  }, [files])
  const comments = d?.comments.items ?? []
  useLayoutEffect(() => {
    if (!d || restore.current === undefined) return
    if (tab === 'talk' && scroll.current) scroll.current.scrollTop = restore.current
    restore.current = undefined
  }, [d, tab])

  const selectTab = (next: 'files' | 'talk') => {
    if (next !== tab) setTarget(null)
    setTab(next)
  }
  const goToFile = (file: DiffFile, line?: number | null) => {
    setTarget({ file, row: line ? commentRow(file, line) : -1 })
    setTab('files')
  }
  useLayoutEffect(() => {
    const root = destination.current
    if (!target || !root || tab !== 'files') return
    // FileDiff использует defaultOpen. Повторный выбор раскрывает и вручную свёрнутый файл,
    // не пересоздавая его и не теряя черновик комментария к коду.
    const toggle = root.querySelector<HTMLButtonElement>('.diff-file > .disclosure-head > .disclosure-toggle')
    if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click()
    // Из обсуждения открывается новый несвёрнутый unified diff: одна строка на DiffLine.
    const row = target.row < 0 ? null : root.querySelectorAll<HTMLElement>('.diff-table .dr')[target.row]
    if (row) row.tabIndex = -1
    const focus = row ?? toggle
    const anchor = row ?? root
    focus?.focus({ preventScroll: true })
    anchor.scrollIntoView({ block: row ? 'center' : 'start', inline: 'nearest' })
  }, [tab, target])
  const problem = tab === 'files' ? d?.diff.error : d?.comments.error
  const hasContent = tab === 'files' ? d?.diff.text !== undefined : d?.comments.items !== undefined
  const browse = () => window.open(it.url, '_blank', 'noopener,noreferrer')
  const mergeTip = blocked ?? (it.mergeable === false ? 'Сервис кода сообщает, что вливание недоступно' : undefined)
  const askReview = () => openDialog({
    kind: 'confirm', title: `Попросить агента проверить PR #${it.index}?`,
    text: `Откроется чат для ревью ${it.repo}, ${it.head} → ${it.base}.`, ok: 'Начать ревью',
    onConfirm: () => { void newChat({ cwd: headCwd ?? cwd }, [
      `Проведи ревью PR #${it.index} в репозитории ${it.repo}.`,
      `Ветки: ${it.head} → ${it.base}.`,
      it.url,
      'Сначала проверь, что используешь изменения именно этих веток. Дай замечания с путями и строками. Не меняй файлы и состояние PR.',
    ].filter(Boolean).join('\n')) },
  })

  return (
    <div className="detail-page pr-detail" role="region" aria-label={`PR #${it.index}`} tabIndex={-1}>
      <DetailBar back="Пулл-реквесты" crumbs={<span>{it.repo}</span>}>
        <RefreshButton compact busy={loadingDetail || !!exact?.checking} onClick={refresh} tip="Обновить этот пулл-реквест" />
        <IconButton label="Копировать ссылку" icon={<Copy />} onClick={() => copy(it.url, 'ссылка на PR')} />
        <IconButton label="Открыть в браузере" icon={<ExternalLink />} onClick={browse} />
        {actionsOn && <MenuButton label="Ещё действия" icon={<Ellipsis />} align="right" items={[
          ...(forYou ? [{ label: `Влить в ${it.base}…`, icon: <GitMerge />, disabled: !!mergeTip, tip: mergeTip, onSelect: () => prAction(it, 'merge') }] : []),
          { label: 'Закрыть PR без вливания…', icon: <XCircle />, danger: true, disabled: !!blocked, tip: blocked ?? undefined, onSelect: () => prAction(it, 'decline') },
        ]} />}
      </DetailBar>
      <div className="dp-scroll" ref={scroll}>
        <header className="dp-head">
          <h1 className="dp-title dp-title-text">{it.title} <span className="dp-key">#{it.index}</span></h1>
          <div className="dp-sub">
            <span className="dp-pr-state" data-state={stateUnknown || !connected ? undefined : it.state} aria-live="polite">
              {stateUnknown || !connected ? <Clock aria-hidden /> : <PrGlyph pr={{ index: it.index, state: it.state, url: it.url, updatedAt: it.updatedAt }} />}{statusWord}
            </span>
            {forYou && <span className="pr-review-for-you">Нужно ваше ревью</span>}
            <span className="dp-pr-meta">
              {it.author && <strong>{it.author}</strong>}
              {it.updatedAt > 0 && <span className="muted" data-tip={new Date(it.updatedAt).toLocaleString('ru-RU')}>обновлён {ago(it.updatedAt, now)}</span>}
            </span>
            <span className="dp-branches"><span className="chip chip-mono" data-tip={`Ветка PR: ${it.head}`}>{it.head}</span><ArrowRight aria-label="в" /><span className="chip chip-mono" data-tip={`Целевая ветка: ${it.base}`}>{it.base}</span></span>
          </div>
        </header>

        <div className="dp-tabs" role="tablist" aria-label="Содержимое PR" onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          const next = event.key === 'Home' ? 'files' : event.key === 'End' ? 'talk' : tab === 'files' ? 'talk' : 'files'
          selectTab(next)
          document.getElementById(`${tabsId}-${next}`)?.focus()
        }}>
          <button type="button" role="tab" className="dp-tab" id={`${tabsId}-files`} aria-controls={tabsId} aria-selected={tab === 'files'} tabIndex={tab === 'files' ? 0 : -1} onClick={() => selectTab('files')}>
            <FileDiffIcon aria-hidden />Изменения{files.length > 1 && <span className="count">{files.length}</span>}
          </button>
          <button type="button" role="tab" className="dp-tab" id={`${tabsId}-talk`} aria-controls={tabsId} aria-selected={tab === 'talk'} tabIndex={tab === 'talk' ? 0 : -1} onClick={() => selectTab('talk')}>
            <MessageSquare aria-hidden />Обсуждение{comments.length > 0 && <span className="count">{comments.length}</span>}
          </button>
        </div>

        <div className="dp-cols">
          <div className="dp-main" id={tabsId} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} tabIndex={0}>
            {!d && loadingDetail && <Skeleton rows={6} label="Загрузка PR…" />}
            {problem && (
                <div className="pr-load-error" role="status">
                  <strong>{tab === 'files' ? 'Не удалось загрузить изменения' : 'Не удалось загрузить комментарии'}</strong>
                  <Button size="sm" icon={<RefreshCw />} onClick={() => setAttempt((n) => n + 1)}>Повторить</Button>
                  <Disclosure summary="Технические подробности"><p>{problem}</p></Disclosure>
                </div>
              )}
            {ok && (!problem || hasContent) && (tab === 'files' ? (
                <>
                  {files.length > 1 && (
                    <nav className="dp-files" aria-label="Изменённые файлы">
                      <ul>
                        {files.map((f, i) => (
                          <li key={`${f.path}:${i}`}>
                            <button type="button" className="dp-file" data-tip={f.path} data-tip-trunc
                              aria-current={target?.file === f ? 'location' : undefined}
                              onClick={() => goToFile(f)}>
                              <span className="ellipsis mono">{f.path}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </nav>
                  )}
                  {files.map((f, i) => {
                    const selected = target?.file === f
                    return <div key={`${f.path}:${i}`} id={`prf-${i}`} className="dp-file-diff" ref={selected ? destination : null}>
                      <FileDiff cwd={headCwd ?? cwd} openSource={!!headCwd} f={f} open={i < 10 || selected}
                        limit={selected && target.row >= 1500 ? target.row + 20 : undefined} hideZeroCounts />
                    </div>
                  })}
                  {files.length > 0 && <p className="muted pr-diff-source">{ok.diff.local ? 'Источник: локальные ветки' : 'Источник: сервис кода'}</p>}
                  {files.length === 0 && <p className="muted pr-drawer-note">Изменений нет.</p>}
                </>
              ) : (
                <>
                  {comments.length === 0 && <p className="dp-card muted">Комментариев пока нет.</p>}
                  <ul className="pr-comments">
                    {comments.map((c, i) => {
                      const file = c.path && commentFile(paths, c.path)
                      const location = c.path && `${c.path}${c.line ? `:${c.line}` : ''}`
                      return <li key={i}>
                        <div className="pr-comment-head">
                          <strong>{c.author ?? 'кто-то'}</strong>
                          {c.at && <span className="muted">{ago(c.at, now)}</span>}
                          {file ? <button type="button" className="pr-comment-location mono" onClick={() => goToFile(file, c.line)}
                            aria-label={`Перейти к изменению ${location}`}>{location}</button>
                            : location && <span className="mono muted">{location}</span>}
                        </div>
                        <div className="md-preview"><Markdown text={c.text} /></div>
                      </li>
                    })}
                  </ul>
                </>
              ))}
          </div>

          <aside className="dp-side">
            <section className="dp-card">
              <h3 className="dp-card-head"><GitMerge aria-hidden />Запрос на слияние <span className="pr-standing" data-k={stateUnknown ? 'none' : st.k}>{stateUnknown ? statusWord : st.label}</span></h3>
              {exact?.error && <p className="muted" role="status">{exact.error}</p>}
              {it.state === 'open' && !stateUnknown && connected && (it.mergeable === false
                ? <p className="muted">Сервис кода сообщает, что вливание недоступно.</p>
                : it.mergeable == null && <p className="muted">Доступность вливания неизвестна.</p>)}
              {actionsOn ? (
                <>
                  {it.mergeable !== false && st.k === 'changes' && <p className="muted">Ревьюеры запросили изменения.</p>}
                  {it.mergeable !== false && st.k === 'review' && <p className="muted">Ревью не завершено. Возможность вливания проверит сервис кода.</p>}
                  <div className="dp-side-actions">
                    {forYou ? <Button icon={<ExternalLink />} onClick={browse}>Открыть PR для ревью в браузере</Button>
                      : <Button icon={<GitMerge />} disabled={!!mergeTip} tip={mergeTip}
                          onClick={() => prAction(it, 'merge')}>Влить в {it.base}</Button>}
                  </div>
                </>
              ) : (
                <p className="muted">{it.state === 'open' ? 'Влить и закрыть можно в браузере.' : it.state === 'merged' ? `Влит в ${it.base}.` : 'Закрыт без вливания.'}</p>
              )}
            </section>
            <section className="dp-side-block">
              <h3 className="dp-label">Ревьюеры</h3>
              {it.reviewers.length ? (
                <ul className="pr-drawer-reviewers dp-reviewers">
                  {it.reviewers.map((r, i) => {
                    const k = reviewKind(r.status)
                    const Icon = REVIEW_ICON[k]
                    const known = reviewerStatusKnown(r.status)
                    return <li key={i} data-k={known ? k : undefined} data-tip={r.status}>
                      {known && <Icon aria-hidden />}<span className="mono">{r.name}</span> <span className="muted">{known ? REVIEW_TIP[k] : 'статус неизвестен'}</span>
                    </li>
                  })}
                </ul>
              ) : <p className="muted">Ревью не запрошено.</p>}
              {!!cwd && !!it.head && !!it.base && connected && it.state === 'open' && <Button size="sm" variant="ghost" icon={<Bot />} onClick={askReview}>Попросить агента о ревью</Button>}
            </section>
            <section className="dp-side-block">
              <h3 className="dp-label">Связанная задача</h3>
              {it.taskId ? (
                <button type="button" className="dp-task" onClick={() => {
                  if (entry && tab === 'talk') discussionPositions.set(entry, scroll.current?.scrollTop ?? 0)
                  else if (entry) discussionPositions.delete(entry)
                  openTask(it.taskId!)
                }} data-tip="Открыть задачу">
                  <span className="chip chip-mono">{it.taskKey ?? it.taskId}</span>
                  {task && <span className="ellipsis">{task.title}</span>}
                </button>
              ) : <p className="muted">Не связан с задачей.</p>}
              {work && <Button size="sm" variant="ghost" className="dp-pr-work" icon={work.kind === 'chat' ? <MessageSquare /> : <FolderGit2 />} tip={work.tip} onClick={work.run}>
                {work.kind === 'chat' ? (st.k === 'changes' ? 'Продолжить в чате' : 'Открыть чат') : 'Открыть рабочее дерево'}
              </Button>}
            </section>
          </aside>
        </div>
      </div>
    </div>
  )
}
