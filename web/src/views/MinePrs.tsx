import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Bot, Ellipsis, ExternalLink, FolderGit2, GitMerge, GitPullRequest, ListFilter, MessageSquare, PanelRight, Search, TriangleAlert, XCircle } from 'lucide-react'
import { getState, openPr, openTask, useFeature, useStore } from '../store'
import { useVisibleRefresh } from '../lib/useVisibleRefresh'
import { PrPage, pendingYourReview, prAction, prStanding, REVIEW_ICON, REVIEW_TIP, reviewerStatusKnown, usePrWork } from './PrPage'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { ConnectPullRequests } from '../components/ConnectPullRequests'
import { loadPrsMine, prActionBlock, prsKey, type PrItem, type PrScope, type PrState } from '../lib/prsMine'
import { activePrFilters, filterPrs, NO_PR_FILTERS, prFilterOptions, type PrFilters } from '../lib/prFilter'
import { openPrSettings } from '../lib/pr'
import { prIdentity } from '../lib/prStateModel'
import { ago, plural, reviewKind } from '../lib/format'
import { useHistoryCutoff } from '../components/WorkspaceParams'
import { loadDraft, saveDraft } from '../lib/draft'
import { useNow } from '../lib/useNow'
import { loadWorktreesOf } from '../ws'
import { Skeleton } from '../components/bits'
import { PrGlyph } from '../components/PrChip'
import { Button, Disclosure, Menu, MenuButton, RefreshButton, Segmented, type MenuItem } from '../components/ui'

let prListScroll = 0

export function PrBranches({ head, base }: { head: string; base: string }) {
  return <span className="mono pr-row-branches">
    <span className="ellipsis" data-tip={`Ветка PR: ${head}`} data-tip-trunc>{head}</span> →
    <span className="ellipsis" data-tip={`Целевая ветка: ${base}`} data-tip-trunc>{base}</span>
  </span>
}

const stop = (e: MouseEvent) => e.stopPropagation()

const STATES: { value: PrState; label: string }[] = [
  { value: 'open', label: 'Открытые' }, { value: 'merged', label: 'Влитые' }, { value: 'declined', label: 'Закрытые' }, { value: 'all', label: 'Все статусы' },
]
const FILTERS: { key: keyof PrFilters; label: string }[] = [
  { key: 'repo', label: 'Репозиторий' }, { key: 'author', label: 'Автор' }, { key: 'reviewer', label: 'Запрошено ревью у' }, { key: 'base', label: 'Целевая ветка' },
]
const NONE: Record<PrState, string> = { open: 'Открытых PR нет', merged: 'Влитых PR нет', declined: 'Закрытых PR нет', all: 'PR нет' }

/**
 * «Пулл-реквесты» as a table: status (Открытые · Влитые · Закрытые · Все) and whose (Все · Мои · На ревью · По задачам),
 * a search and «Фильтры» over the fields the PR service gives. A row opens the PR; its button goes to the branch's chat or
 * worktree when the harness has one.
 */
export function MinePrs() {
  const filtersOn = useFeature('prs-filters') // older servers: open PRs, «Мои» / «По задачам» only
  const [scopeRaw, setScopeState] = useState<PrScope>(() => loadDraft<PrScope>('prs:scope') ?? 'mine')
  const [stateRaw, setStateState] = useState<PrState>(() => loadDraft<PrState>('prs:state') ?? 'open')
  const scope: PrScope = filtersOn || scopeRaw === 'mine' || scopeRaw === 'tracked' ? scopeRaw : 'mine'
  const state: PrState = filtersOn ? stateRaw : 'open'
  const setScope = (v: PrScope) => { setScopeState(v); saveDraft('prs:scope', v === 'mine' ? null : v) }
  const setPrState = (v: PrState) => { setStateState(v); saveDraft('prs:state', v === 'open' ? null : v) }
  const key = prsKey(scope, state)
  const active = useStore((s) => s.settings?.integrations?.pr?.active)
  const cached = useStore((s) => s.prsMine[key])
  const data = active === false ? 'off' : cached
  const now = useNow()
  const refreshing = useStore((s) => !!s.prsLoading[key])
  const refresh = () => loadPrsMine(scope, true, state)
  // the PR page over the list (store view): the list stays mounted under it, its filters and scroll kept
  const sel = useStore((s) => (s.view.kind === 'screen' && s.view.detail?.kind === 'pr' ? s.view.detail.pr : null))
  useVisibleRefresh(active !== false && !sel ? key : null, () => {
    const prior = getState().prsMine[key]
    if (prior && typeof prior === 'object' && 'at' in prior && Date.now() - prior.at < 60_000) return
    loadPrsMine(scope, true, state)
  })
  const [query, setQueryState] = useState(() => loadDraft<string>('prs:query') ?? '')
  const setQuery = (value: string) => { setQueryState(value); saveDraft('prs:query', value || null) }
  const [filters, setFiltersState] = useState<PrFilters>(() => loadDraft<PrFilters>('prs:filters') ?? NO_PR_FILTERS)
  const setFilters = (value: PrFilters) => { setFiltersState(value); saveDraft('prs:filters', activePrFilters(value) ? value : null) }
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filtersRef = useRef<HTMLButtonElement>(null)

  const list = data && typeof data === 'object' && 'items' in data ? data : null
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = prListScroll }, [!!list])
  const repoErrors = (list?.errors ?? []).filter((e): e is { repo: string; error: string } => !!e.repo)
  const warnings = list?.errors.filter(e => !e.repo) ?? []
  const incomplete = !!list?.refreshError || !!repoErrors.length || !!warnings.length
  const all = useMemo(() => [...(list?.items ?? [])].sort((a, b) => b.updatedAt - a.updatedAt), [list])
  const cutoff = useHistoryCutoff()
  const [showEarlier, setShowEarlier] = useState(false)
  const matched = useMemo(() => filterPrs(all, query, filters), [all, query, filters])
  const recent = useMemo(() => !cutoff || query.trim() ? matched : matched.filter(p =>
    !['merged', 'declined', 'closed'].includes(p.state) || !p.updatedAt || p.updatedAt >= cutoff), [matched, cutoff, query])
  const rows = showEarlier ? matched : recent
  const hidden = matched.length - recent.length
  const options = useMemo(() => prFilterOptions(all), [all])
  const nFilters = activePrFilters(filters)
  const narrowed = nFilters > 0 || !!query.trim()

  // the row's button goes to a worktree of its branch: the repositories' worktree lists are needed
  const worktrees = useStore((s) => s.worktrees)
  useEffect(() => {
    const missing = [...new Set(all.map((i) => i.workspaceId).filter((id): id is string => !!id && !worktrees[id]))]
    if (missing.length) void loadWorktreesOf(missing)
  }, [all])

  const filterItems: MenuItem[] = FILTERS.map(({ key: k, label }) => ({
    label, hint: filters[k] || undefined, disabled: !options[k].length,
    children: [
      { label: 'Любой', hint: filters[k] ? undefined : '✓', onSelect: () => setFilters({ ...filters, [k]: '' }) },
      ...options[k].map((v) => ({ label: v, hint: filters[k] === v ? '✓' : undefined, onSelect: () => setFilters({ ...filters, [k]: v }) })),
    ],
  }))
  if (nFilters) filterItems.push({ label: 'Сбросить фильтры', divider: true, onSelect: () => setFilters(NO_PR_FILTERS) })

  const scopes = [
    ...(filtersOn ? [{ value: 'all' as const, label: 'Все PR', hint: 'Все PR проектов с origin на сервере' }] : []),
    { value: 'mine' as const, label: 'Мои', hint: 'Мои PR в проектах с origin на сервере' },
    ...(filtersOn ? [{ value: 'review' as const, label: 'Я в ревьюерах', hint: 'PR, где вам назначено ревью' }] : []),
    { value: 'tracked' as const, label: 'По задачам', hint: 'PR веток задач и рабочих деревьев harness' },
  ]
  const whose = scope === 'mine' ? 'Ваши PR во всех репозиториях' : scope === 'review' ? 'PR с вашим ревью' : scope === 'tracked' ? 'PR веток задач' : 'PR зарегистрированных репозиториев'

  return (
    <>
    <div className="prs-view" inert={!!sel}>
      <header className="view-head">
        <h1>Пулл-реквесты</h1>
        {list && <span className="count">{narrowed ? `${rows.length} из ${all.length}` : all.length}</span>}
        {(scope === 'mine' || scope === 'review') && list?.me && <span className="muted">как <span className="mono">{list.me}</span>{list.meSource === 'os' && <> (имя пользователя ОС, <button type="button" className="link" onClick={openPrSettings}>уточнить</button>)</>}</span>}
        <span className="grow" />
        {list && <span className="muted num" role="status">{refreshing ? 'Обновляем список…' : `Проверено ${ago(list.at, now)}`}</span>}
        {data !== 'off' && <RefreshButton busy={refreshing} onClick={refresh} tip="Обновить список пулл-реквестов" />}
      </header>
      {list?.refreshError && <p className="banner" role="status">Не удалось обновить PR. Показан предыдущий список. {list.refreshError}</p>}
      {warnings.map((e, i) => <p className="banner" role="status" key={i}>{e.error}</p>)}
      {repoErrors.length > 0 && all.length > 0 && <p className="banner" role="status">Часть репозиториев не ответила. Их данные могут быть устаревшими.</p>}
      {data !== 'off' && (
        <div className="prs-toolbar">
          <div className="search prs-search">
            <Search aria-hidden />
            <input className="input" type="search" placeholder="Поиск PR" data-tip="Название, номер, ветка, автор или задача" aria-label="Поиск PR" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <button ref={filtersRef} type="button" className="btn btn-ghost btn-sm" aria-haspopup="menu" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
            <ListFilter />Фильтры{nFilters > 0 && <span className="count">{nFilters}</span>}
          </button>
          <Menu anchor={filtersRef} open={filtersOpen} onClose={() => setFiltersOpen(false)} items={filterItems} label="Фильтр пулл-реквестов" />
          {filtersOn && <Segmented size="sm" label="Статус PR" value={state} onChange={setPrState} options={STATES} />}
          <Segmented size="sm" label="Какие PR" value={scope} onChange={setScope} options={scopes} />
        </div>
      )}
      {data === undefined || data === null ? (
        <div className="prs-list"><Skeleton rows={6} label="Загрузка PR…" /></div>
      ) : data === 'off' ? (
        <ConnectPullRequests />
      ) : 'error' in data ? (
        <div className="empty">
          <TriangleAlert className="empty-icon" aria-hidden />
          <h2>Не удалось получить PR</h2>
          <Button size="sm" busy={refreshing} onClick={refresh}>Повторить запрос</Button>
          <Disclosure summary="Технические подробности"><p className="mono">{data.error}</p></Disclosure>
        </div>
      ) : (
        <div ref={scroll} onScroll={(e) => { prListScroll = e.currentTarget.scrollTop }} className="prs-list">
          {all.length === 0 && incomplete && (
            <div className="empty">
              <TriangleAlert className="empty-icon" aria-hidden />
              <h2>Список PR не подтверждён</h2>
              <Button size="sm" busy={refreshing} onClick={refresh}>Повторить запрос</Button>
            </div>
          )}
          {all.length === 0 && !incomplete && (
            <div className="empty">
              <GitPullRequest className="empty-icon" aria-hidden />
              <h2>{NONE[state]}</h2>
              {filtersOn && (scope !== 'all' || state !== 'all') ?
                <Button size="sm" onClick={() => { setScope('all'); setPrState('all'); setQuery(''); setFilters(NO_PR_FILTERS) }}>Показать все PR</Button>
                : <p>{whose} появятся здесь.</p>}
            </div>
          )}
          {all.length > 0 && matched.length === 0 && (
            <div className="empty">
              <Search className="empty-icon" aria-hidden />
              <h2>Ничего не найдено</h2>
              <p>Попробуйте другой запрос или снимите фильтры.</p>
              <Button onClick={() => { setQuery(''); setFilters(NO_PR_FILTERS) }}>Сбросить фильтры</Button>
            </div>
          )}
          {rows.length > 0 && (
            <div className="pr-table" role="table" aria-label="Пулл-реквесты">
              <div className="pr-tr pr-th" role="row">
                <span role="columnheader">ID</span>
                <span role="columnheader">Название / контекст</span>
                <span role="columnheader">Рецензенты</span>
                <span role="columnheader">Состояние</span>
                <span role="columnheader">Обновлено</span>
                <span role="columnheader" aria-label="Действие" />
              </div>
              {rows.map((it) => <PrRow key={it.url ?? `${it.repo}#${it.index}`} it={it} now={now} viewer={list?.me} />)}
            </div>
          )}
          {hidden > 0 && <button type="button" className="btn btn-ghost btn-sm scroll-more" aria-expanded={showEarlier}
            onClick={() => setShowEarlier(!showEarlier)}>{showEarlier ? 'Свернуть историю' : `Показать более ранние · ${hidden}`}</button>}
          {repoErrors.length > 0 && (
            <Disclosure className="prs-errors" summary={<span className="muted">Не ответили {repoErrors.length} {plural(repoErrors.length, 'репозиторий', 'репозитория', 'репозиториев')}</span>}>
              <ul>{repoErrors.map((e) => <li key={e.repo}><strong>{e.repo}</strong> <span className="muted mono">{e.error}</span></li>)}</ul>
            </Disclosure>
          )}
        </div>
      )}
    </div>
    {sel && <ErrorBoundary area="страницу PR"><PrPage key={`${sel.repo}#${sel.index}`} pr={sel} viewer={list?.me} /></ErrorBoundary>}
    </>
  )
}

function PrRow({ it, now, viewer }: { it: PrItem; now: number; viewer?: string | null }) {
  const work = usePrWork(it)
  const connected = useStore((state) => state.conn === 'open')
  const exact = useStore((s) => s.prsExact[prIdentity(it)])
  const exactOn = useFeature('pr-exact-status')
  const actionsOn = useFeature('pr-actions') && exactOn && !!it.workspaceId && it.state === 'open'
  const blocked = !connected ? 'Нет связи с сервером.' : prActionBlock(it, exact)
  const pending = exact ? exact.mutation : it.mutation
  const status = pending === 'pending' ? 'Операция выполняется' : pending === 'unknown' || exact?.error ? 'Статус не подтверждён' : null
  const st = prStanding(it)
  const browse = () => window.open(it.url, '_blank', 'noopener,noreferrer')
  // newer servers: the row opens the PR here (its diff, comments); the menu opens it in the browser
  const detail = useFeature('pr-detail') && !!it.workspaceId
  const pick = () => (detail ? openPr(it) : browse())
  const menu: MenuItem[] = [
    ...(detail ? [{ label: 'Открыть PR здесь', icon: <PanelRight />, onSelect: () => openPr(it) }] : []),
    { label: 'Открыть в браузере', icon: <ExternalLink />, onSelect: browse },
    ...(it.taskId ? [{ label: `Задача ${it.taskKey ?? it.taskId}`, icon: <FolderGit2 />, onSelect: () => openTask(it.taskId!) }] : []),
    ...(actionsOn ? [
      {
        label: `Влить в ${it.base}`, icon: <GitMerge />, divider: true, disabled: !!blocked || it.mergeable === false, onSelect: () => prAction(it, 'merge'),
        tip: blocked ?? (it.mergeable === false ? 'Сервис кода сообщает, что вливание недоступно' : undefined),
      },
      { label: 'Закрыть без вливания…', icon: <XCircle />, danger: true, disabled: !!blocked, tip: blocked ?? undefined, onSelect: () => prAction(it, 'decline') },
    ] : []),
  ]
  return (
    <div className="pr-tr pr-row-link" role="row" tabIndex={0} aria-description={detail ? 'Открыть PR: изменения и комментарии' : 'Открыть PR в новой вкладке'}
      data-tip={it.title} data-tip-trunc onClick={pick}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick() } }}>
      <span role="cell" className="pr-td-id mono"><PrGlyph pr={{ index: it.index, state: it.state, url: it.url, updatedAt: it.updatedAt }} />#{it.index}</span>
      <span role="cell" className="pr-row-main">
        <span className="pr-row-title ellipsis"><strong>{it.title}</strong></span>
        <span className="pr-row-meta">
          {it.author && <span data-tip={it.author} data-tip-trunc>{it.author}</span>}
          <span data-tip={it.repo} data-tip-trunc>{it.repo}</span>
          <PrBranches head={it.head} base={it.base} />
          {it.taskId && <button type="button" className="chip chip-mono" onClick={(e) => { stop(e); openTask(it.taskId!) }} data-tip="Открыть задачу">{it.taskKey ?? it.taskId}</button>}
          {it.sessionId && <span className="chip pr-agent" data-tip="С этим PR связан чат"><Bot aria-hidden />чат</span>}
        </span>
      </span>
      <span role="cell" className="pr-reviewers">
        {it.reviewers.length ? it.reviewers.map((r, i) => {
          const k = reviewKind(r.status)
          const Icon = REVIEW_ICON[k]
          const known = reviewerStatusKnown(r.status)
          return <span key={i} className="chip pr-reviewer" data-k={known ? k : undefined} data-tip={`${r.name ?? 'Ревьюер'}: ${known ? REVIEW_TIP[k] : 'статус неизвестен'}`}>
            {known && <Icon aria-hidden />}<span className="ellipsis">{r.name ?? '—'}</span>
          </span>
        }) : <span className="muted">нет</span>}
      </span>
      <span role="cell" className="pr-standing-cell">
        {pendingYourReview(it, viewer) && <span className="pr-review-for-you">Нужно ваше ревью</span>}
        <span className="pr-standing" data-k={status ? 'none' : st.k}>{status ?? st.label}</span>
      </span>
      <span role="cell" className="muted" data-tip={new Date(it.updatedAt).toLocaleString('ru-RU')}>{ago(it.updatedAt, now)}</span>
      <span role="cell" className="pr-actions" onClick={stop} onKeyDown={(e) => e.stopPropagation()}>
        {/* only the way back to the work behind the PR: opening the PR itself is the row's own click */}
        {work && <Button size="sm" tip={work.tip} icon={work.kind === 'chat' ? <MessageSquare /> : <FolderGit2 />} onClick={work.run}>{work.kind === 'chat' ? 'К чату' : 'К дереву'}</Button>}
        <MenuButton label={`Действия с PR #${it.index}`} icon={<Ellipsis />} align="right" className="icon-btn-sm" items={menu} />
      </span>
    </div>
  )
}
