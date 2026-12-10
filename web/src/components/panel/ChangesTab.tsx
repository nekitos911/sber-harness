import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { ArrowRight, ChevronDown, ChevronRight, ClipboardCopy, Ellipsis, ExternalLink, Eye, File, FileCode, FileDiff, FileJson, FileText, Folder, FolderOpen, GitBranch, GitCompare, GitPullRequest, Minus, Plus, RotateCcw, Search, Sparkles } from 'lucide-react'
import { api, qs } from '../../api'
import { activeTabOfView, openDialog, openTab, openTask, openWorktree, setState, showPanel, toast, useFeature, useStore, wtKey } from '../../store'
import { basename, normPath, plural, relTime, shortHash } from '../../lib/format'
import { loadDraft, saveDraft } from '../../lib/draft'
import { gsLetter, refreshGit, splitPath, useGit, useGitWatch } from '../../lib/git'
import { parseDiff, type DiffFile } from '../../lib/diff'
import { useNow } from '../../lib/useNow'
import type { GitCommit, GitFile, GitSuggest, Settings } from '../../types'
import { Button, Disclosure, isMenuKey, Menu, MenuButton, Segmented, type MenuItem } from '../ui'
import { openPrSettings, usePr } from '../../lib/pr'
import { Skeleton } from '../bits'
import { GenerateStatus, useGenerate } from '../GenerateMessage'
import { AgentGitLine } from '../AgentGit'
import { currentVia, gitAction, gitActionKey, type GitVia } from '../../lib/agentGit'
import { runAction, useActionJob } from '../../lib/jobs'
import { BranchPicker } from '../pickers/BranchPicker'
import { copy, openFile, openFolder, REVEAL } from '../WorktreeMenu'
import { changedFolders } from '../../lib/changedFolders'
import { flowState } from '../../lib/flow'
import { useRelatedWorktrees } from '../../lib/git'
import { Changes } from './OverviewTab'

// what the agent wrote per change set: a remount (tab switch, panel toggle) shows it again without a new run
const generatedCache = new Map<string, { title: string; body: string }>()

const STATUS_LABEL: Record<GitFile['status'], string> = { M: 'изменён', A: 'добавлен', D: 'удалён', R: 'переименован', '?': 'новый, не в git', U: 'конфликт' }
const TITLE_MAX = 72
const isNewFile = (f: GitFile) => f.x === '?' || f.x === 'A'

/** The message box holds title and body as one text: the first line is the title. */
const split = (msg: string) => { const [t = '', ...rest] = msg.split('\n'); return { title: t.trim(), body: rest.join('\n').trim() } }
const join = (g: { title: string; body: string }) => (g.body ? `${g.title}\n\n${g.body}` : g.title)

/**
 * «Изменения» (like Orca's source control): PR button, file search and «⋯»; the branch with the change totals and its
 * upstream; one message box (✨ writes it); a split «Закоммитить» button; staged and unstaged files; commits folded below.
 */
/** `inline`: a worktree of a chat in the projects folder, shown inside that chat's panel (never the folder list again). */
export function ChangesTab({ cwd, inline = false }: { cwd: string; inline?: boolean }) {
  const prEnabled = useStore((s) => s.integrations.pr)
  const prSupported = useFeature('pr-status')
  const stageOn = useFeature('git-stage')
  const git = useGit(cwd)
  useGitWatch(inline ? cwd : null) // a worktree shown inside a folder chat: App watches only the view's own folder
  const now = useNow()
  const pr = usePr(prEnabled && prSupported ? cwd : null)
  const [suggest, setSuggest] = useState<GitSuggest | null>(null)
  const [log, setLog] = useState<GitCommit[] | null>(null)
  const draftKey = `commit:${normPath(cwd)}`
  const [saved] = useState(() => loadDraft<{ title: string; body: string }>(draftKey)) // typed before a reload
  const [msg, setMsg] = useState(saved ? join(saved) : '')
  const touched = useRef(!!saved) // once the user edits, prefill never overwrites their text
  const generated = useRef(false) // the box holds the agent's text: the template prefill no longer replaces it
  const gen = useGenerate(cwd, 'commit')
  const gitJob = useActionJob(gitActionKey(cwd))
  const agentRunning = useStore((s) => s.agentGit[wtKey(cwd)]?.status === 'running')
  const busy = (!!gitJob && !gitJob.error) || agentRunning
  const gitBlocked = busy || !!gitJob?.error
  const groupModeKey = `scm-grouped:${normPath(cwd)}`
  const [byFolder, setByFolder] = useState(() => loadDraft<boolean>(groupModeKey) === true)
  const [query, setQuery] = useState<string | null>(null) // null = the search field is closed
  const [showExcluded, setShowExcluded] = useState(false)
  const [menu, setMenu] = useState<'more' | 'split' | null>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const splitRef = useRef<HTMLButtonElement>(null)
  const commitsKey = `commits:open:${normPath(cwd)}`
  const [commitsOpen, setCommitsOpenState] = useState(() => loadDraft<boolean>(commitsKey) ?? false)
  const setCommitsOpen = (v: boolean) => { setCommitsOpenState(v); saveDraft(commitsKey, v || null) }

  const status = git?.status ?? null
  const filesSig = status?.files.map((f) => f.status + f.path).join('|') ?? ''
  const branch = status?.branch
  const ready = !!status

  // Refetch the prefill and log when the change set or branch changes, not on every status object.
  useEffect(() => {
    if (!ready) return
    let live = true
    api<GitSuggest>('GET', `/git/suggest${qs({ cwd })}`).then((s) => {
      if (!live || (s.branch && s.branch !== branch)) return
      setSuggest({ ...s, branch: s.branch ?? branch ?? null })
      if (!touched.current && !generated.current) setMsg(join(s.commit))
    }, () => undefined)
    api<GitCommit[]>('GET', `/git/log${qs({ cwd, n: 12 })}`).then((l) => { if (live) setLog(l) }, () => undefined)
    return () => { live = false }
  }, [cwd, filesSig, branch, ready])

  // The change set: sorted paths with their status and the diff stat. The ✨ message belongs to one change set.
  const commitFiles = status?.files.filter((f) => !f.service) ?? []
  const statSig = commitFiles.map((f) => `${f.status}${f.path}:${f.added}/${f.removed}`).sort().join('|')
  const changeSig = `${normPath(cwd)}|${statSig}|${status?.totals?.added}/${status?.totals?.removed}`
  const hasChanges = commitFiles.length > 0
  // a message the agent wrote is kept for its change set: coming back to the panel shows it instead of the template
  const generatedSig = useRef<string | null>(null)
  useEffect(() => {
    const cached = generatedCache.get(changeSig)
    if (!cached || touched.current || generatedSig.current === changeSig) return
    generatedSig.current = changeSig
    generated.current = true
    setMsg(join(cached))
  }, [changeSig])
  const generate = async () => {
    const r = await gen.run()
    if (!r || touched.current) return // never over what the person typed meanwhile
    generatedCache.set(changeSig, r)
    generatedSig.current = changeSig
    generated.current = true
    setMsg(join(r))
  }

  if (git?.error) return inline ? <p className="wpanel-note">{git.error}</p> : <LinkedWorktrees cwd={cwd} />
  if (!status) return <div className="wpanel-section"><Skeleton rows={4} /></div>

  const edit = (v: string) => {
    touched.current = true
    if (gen.running) gen.cancel() // typing wins over a message still being written
    setMsg(v)
    saveDraft(draftKey, split(v))
  }
  // the message is committed: the box starts over (a new change set may get a new generated message)
  const committed = () => {
    touched.current = false
    generated.current = false
    saveDraft(draftKey, null)
    setMsg('')
  }

  const files = commitFiles.sort((a, b) => pathOrder.compare(a.path, b.path))
  const service = status.files.filter((f) => f.service)
  // staging: only when the server reports it (GitFile.staged) and can change it (feature git-stage); else commit-all
  const staged = stageOn ? files.filter((f) => f.staged) : []
  const unstaged = stageOn ? files.filter((f) => !f.staged) : files
  const { title } = split(msg)
  const via = currentVia()

  // staged: only what is in the index; push: then push (one request, the agent too)
  const commit = async (andPush = false) => {
    if (gitBlocked) return
    // through the agent (git.via «agent»): its hooks and skills run; the line under the button follows it
    const res = await gitAction<{ hash: string; push?: { summary?: string; output?: string } }>(cwd, 'commit',
      { message: join(split(msg)), ...(staged.length ? { staged: true } : {}), ...(andPush ? { push: true } : {}) }, via, committed)
    if (!res || res === 'agent') return
    toast(`Закоммичено ${shortHash(res.hash)}${res.push ? ` · ${res.push.summary || 'отправлено'}` : ''}`, 'ok')
    committed()
    refreshGit(cwd)
  }
  const push = async () => {
    if (gitBlocked) return
    const res = await gitAction<{ summary?: string; output?: string }>(cwd, 'push', {}, via)
    if (!res || res === 'agent') return
    // «Новая ветка feature/T-2 в origin»; git's own words in the toast's details only
    toast(res.summary || res.output?.trim().split('\n').pop() || 'Отправлено', 'ok')
    refreshGit(cwd)
  }
  // paths, or every change at once ({ all: true }: «Добавить всё в индекс» / «Убрать всё из индекса»)
  const stage = (paths: string[] | 'all', on: boolean) => {
    if (gitBlocked) return
    return runAction(gitActionKey(cwd), on ? 'Добавляем в индекс' : 'Убираем из индекса', async () => {
      await api('POST', `/git/${on ? 'stage' : 'unstage'}`, paths === 'all' ? { cwd, all: true } : { cwd, paths }, { timeoutMs: 30000 })
      await refreshGit(cwd)
      toast(on ? 'Файлы добавлены в индекс' : 'Файлы убраны из индекса', 'ok')
    })
  }
  const discardPaths = async (paths: string[]) => {
    const ok = await runAction(gitActionKey(cwd), 'Отменяем изменения', async () => {
      await api('POST', '/git/discard', { cwd, paths, confirm: true })
      refreshGit(cwd)
      toast('Изменения отменены', 'ok')
      return true
    }, { inline: true, confirmOutcome: true, onError: (message) => { throw new Error(message) } })
    return ok === true
  }
  const discard = (f: GitFile) => openDialog({
    kind: 'confirm', title: `Отменить изменения в ${splitPath(f.path).name}?`, danger: true, ok: 'Отменить изменения',
    text: isNewFile(f) ? `Новый файл ${f.path} будет удалён.` : `Изменения в ${f.path} будут потеряны.`,
    // confirm: true only after this dialog — the server refuses a discard without it
    wait: true, onConfirm: () => discardPaths([f.path]),
  })
  // a group's «↶» (as in Orca): new files are deleted, changed ones go back to the last commit
  const discardAll = (list: GitFile[], excluded = false) => {
    const fresh = list.filter(isNewFile).length
    const removeOnly = fresh === list.length
    const action = removeOnly ? 'Удалить файлы' : 'Сбросить изменения'
    const scope = excluded ? 'Исключены из коммита' : 'Изменения'
    openDialog({
      kind: 'confirm', title: `${action} из группы «${scope}» (${list.length})?`, danger: true, ok: action,
      text: [fresh && `Новые файлы будут удалены: ${fresh}.`, list.length - fresh && `Изменённые файлы вернутся к последнему коммиту: ${list.length - fresh}.`].filter(Boolean).join(' '),
      wait: true, onConfirm: () => discardPaths(list.map((f) => f.path)),
    })
  }
  const createPr = () => openDialog({ kind: 'pr', cwd, base: suggest?.pr.base ?? undefined })

  // the primary action follows the state: commit the selection, everything, or push what is ahead
  // a branch never pushed (no upstream) is published by the main button too — not hidden under the arrow
  const confirmedBase = suggest && suggest.branch === branch ? suggest.pr.base : null
  const unpublished = !status.upstream && !!branch && !!confirmedBase && branch !== confirmedBase
  const mode: 'selected' | 'all' | 'push' = staged.length ? 'selected' : files.length || (!status.ahead && !unpublished) ? 'all' : 'push'
  const primaryLabel = gitJob?.error ? 'Проверьте результат' : busy ? `${gitJob?.step || gitJob?.label || 'Агент выполняет операцию'}…`
    : mode === 'selected' ? `Закоммитить выбранные (${staged.length})` : mode === 'push' ? (unpublished ? 'Опубликовать ветку' : `Push ↑${status.ahead}`) : 'Закоммитить всё'
  const primaryDisabled = gitBlocked || gen.running || (mode === 'push' ? false : !files.length || !title)
  const primary = () => (mode === 'push' ? void push() : void commit())
  const splitItems: MenuItem[] = [
    { label: 'Закоммитить и отправить', disabled: gitBlocked || !files.length || !title, onSelect: () => void commit(true) },
    { label: 'Только push', disabled: gitBlocked, onSelect: () => void push() },
    { label: 'Создать PR', disabled: gitBlocked || !prEnabled, onSelect: createPr },
    ...(stageOn ? [
      { label: 'Добавить всё в индекс', divider: true, disabled: gitBlocked || !unstaged.length, onSelect: () => void stage('all', true) },
      { label: 'Убрать всё из индекса', disabled: gitBlocked || !staged.length, onSelect: () => void stage('all', false) },
    ] : []),
  ]
  const moreItems: MenuItem[] = [
    { label: 'Обновить', onSelect: () => refreshGit(cwd) },
    ...(service.length ? [{ label: showExcluded ? 'Скрыть исключённые файлы' : `Показать исключённые файлы (${service.length})`, onSelect: () => setShowExcluded(!showExcluded) }] : []),
    { label: 'Просмотреть весь дифф', disabled: !files.length, onSelect: () => openTab({ kind: 'diff', cwd, path: null }) },
    { label: 'Открыть папку', onSelect: () => openFolder(cwd) },
    ...(via ? [
      { label: `${via === 'agent' ? '✓ ' : ''}Через агента`, divider: true, actionKey: 'settings:git-via', hint: 'работают хуки и навыки GigaCode', onSelect: () => void saveVia('agent') },
      { label: `${via === 'harness' ? '✓ ' : ''}Напрямую`, actionKey: 'settings:git-via', hint: 'git из harness', onSelect: () => void saveVia('harness') },
    ] : []),
  ]
  const q = query?.trim().toLowerCase() ?? ''
  const match = (f: GitFile) => !q || f.path.toLowerCase().includes(q)
  const prInfo = pr && typeof pr === 'object' && 'index' in pr ? pr : null
  const totals = status.totals
  const visibleService = service.filter(match)
  const taskKey = suggest?.taskId ? suggest.key ?? suggest.taskId : null

  return (
    <div className="scm">
      <div className="scm-head">
        {/* «Создать PR» lives in the step strip below (when it is the next step) and the commit menu, never as a dead button */}
        {prInfo && <a className="btn btn-sm" href={prInfo.url} target="_blank" rel="noreferrer noopener" data-tip={prInfo.title}><GitPullRequest />Открыть PR #{prInfo.index}</a>}
        {taskKey && suggest?.taskId && <button type="button" className="chip chip-mono" data-tip="Открыть задачу" onClick={() => openTask(suggest.taskId!)}>{taskKey}</button>}
        <span className="grow" />
        <button type="button" className="icon-btn icon-btn-sm" aria-label="Искать файл" aria-pressed={query !== null} data-tip="Искать в изменённых файлах" onClick={() => setQuery(query === null ? '' : null)}><Search /></button>
        <button ref={moreRef} type="button" className="icon-btn icon-btn-sm" aria-label="Ещё" aria-expanded={menu === 'more'} onClick={() => setMenu(menu === 'more' ? null : 'more')}><Ellipsis /></button>
        <Menu anchor={moreRef} open={menu === 'more'} onClose={() => setMenu(null)} items={moreItems} label="Изменения" placement="bottom-end" />
      </div>

      {(inline || !branch || !!totals && (totals.added > 0 || totals.removed > 0)) && <div className="scm-branch">
        {(inline || !branch) && <BranchPicker cwd={cwd} branch={branch} placement="bottom-start" label="Сменить ветку">
          <GitBranch aria-hidden /><span className="mono ellipsis">{branch ?? 'нет ветки'}</span><ChevronDown aria-hidden />
        </BranchPicker>}
        {totals && (totals.added > 0 || totals.removed > 0) && (
          <LineCounts added={totals.added} removed={totals.removed} />
        )}
      </div>}
      {status.upstream && (
        <div className="scm-upstream">
          <ArrowRight aria-hidden /><span className="mono ellipsis">{status.upstream}</span>
          <span className="num muted" data-tip="Впереди / позади upstream">↑{status.ahead} ↓{status.behind}</span>
          {status.webUrl && <a className="icon-btn icon-btn-sm" href={status.webUrl} target="_blank" rel="noreferrer noopener" aria-label="Открыть в репозитории" data-tip="Открыть ветку в репозитории"><ExternalLink /></a>}
        </div>
      )}

      {hasChanges && <>
        <div className="scm-message" data-generating={gen.running || undefined}>
          <textarea className="textarea" aria-label="Сообщение коммита" placeholder="Сообщение коммита" rows={3} value={msg} disabled={gen.running} onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !primaryDisabled) { e.preventDefault(); primary() } }} />
          {gen.on && (
            <button type="button" className="icon-btn icon-btn-sm scm-gen" aria-label="Сгенерировать сообщение" data-tip="Сгенерировать: GigaCode напишет по изменениям и задаче"
              disabled={gen.running} onClick={() => { touched.current = false; saveDraft(draftKey, null); void generate() }}>
              <Sparkles className={gen.running ? 'spinner' : undefined} />
            </button>
          )}
        </div>
        {title.length > TITLE_MAX && <p className="scm-hint">Первая строка станет заголовком: <span className="num">{title.length}/{TITLE_MAX}</span>, лучше короче.</p>}
        <GenerateStatus g={gen} onRetry={() => void generate()} />
      </>}

      <div className="split-btn">
        <Button variant="primary" busy={busy} disabled={primaryDisabled} onClick={primary}>{primaryLabel}</Button>
        <button ref={splitRef} type="button" className="btn btn-primary split-more" aria-label="Другие действия" aria-expanded={menu === 'split'} disabled={!!busy}
          onClick={() => setMenu(menu === 'split' ? null : 'split')}><ChevronDown /></button>
        <Menu anchor={splitRef} open={menu === 'split'} onClose={() => setMenu(null)} items={splitItems} label="Коммит и отправка" placement="bottom-end" />
      </div>
      <AgentGitLine cwd={cwd} />

      {query !== null && (
        <input className="input scm-search" autoFocus placeholder="Найти файл" aria-label="Найти в изменённых файлах" value={query}
          onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery(null)} />
      )}
      {files.length === 0 && <p className="muted scm-clean">{service.length ? 'Нет изменений для коммита.' : 'Рабочая копия чистая.'}</p>}
      {confirmedBase && <FlowStrip cwd={cwd} changed={files.length} ahead={status.ahead} upstream={!!status.upstream} branch={branch} base={confirmedBase}
        pr={prInfo} prEnabled={prEnabled} onCreatePr={createPr} />}
      {files.length > 0 && <div className="scm-list-view">
        <Segmented size="sm" label="Вид изменённых файлов" value={byFolder ? 'folders' : 'list'} options={[
          { value: 'list', label: 'Список' }, { value: 'folders', label: 'По папкам' },
        ]} onChange={(v) => { setByFolder(v === 'folders'); saveDraft(groupModeKey, v === 'folders' ? true : null) }} />
      </div>}
      {staged.length > 0 && (
        <FileGroup label="Проиндексировано" files={staged.filter(match)} total={staged.length} groupedByFolder={byFolder && !q} cwd={cwd} git={git} staged stageOn={stageOn} blocked={gitBlocked}
          onAll={() => void stage('all', false)} onStage={(f) => void stage([f.path], false)} onDiscard={discard} />
      )}
      {unstaged.length > 0 && (
        <FileGroup label="Изменения" files={unstaged.filter(match)} total={unstaged.length} groupedByFolder={byFolder && !q} cwd={cwd} git={git} stageOn={stageOn} blocked={gitBlocked}
          onAll={() => void stage('all', true)} onStage={(f) => void stage([f.path], true)} onDiscard={discard} onDiscardAll={() => discardAll(unstaged)} />
      )}
      {(showExcluded || q) && visibleService.length > 0 && (
        <Disclosure className="service-files" summary={<>Исключены из коммита <span className="num muted">{visibleService.length}</span></>}
          actions={stageOn && <MenuButton className="icon-btn-sm" label="Действия с исключёнными файлами" icon={<Ellipsis />} placement="bottom-end"
            items={[{ label: visibleService.every(isNewFile) ? 'Удалить новые файлы…' : 'Сбросить изменения в файлах…', danger: true, disabled: gitBlocked, onSelect: () => discardAll(visibleService, true) }]} />}>
          <p className="muted scm-clean">Файлы исключены правилом <code>git.excludeFromCommit</code>.</p>
          <ul className="change-list">{visibleService.map((f) => <ChangeRow key={f.path} cwd={cwd} f={f} git={git} stageOn={stageOn} blocked={gitBlocked} onDiscard={() => discard(f)} />)}</ul>
        </Disclosure>
      )}

      <section className="scm-group">
        <button type="button" className="scm-group-head" aria-expanded={commitsOpen} onClick={() => setCommitsOpen(!commitsOpen)}>
          <ChevronRight className="chev" aria-hidden />Коммиты{log && <span className="num muted">{log.length}</span>}
        </button>
        {commitsOpen && (log === null ? <Skeleton rows={3} /> : log.length === 0 ? <p className="muted">Коммитов пока нет.</p> : (
          <div>
            {log.map((c) => <CommitRow key={c.hash} cwd={cwd} c={c} now={now} />)}
          </div>
        ))}
      </section>
    </div>
  )
}

const DIFF_LETTER: Record<DiffFile['status'], GitFile['status']> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', binary: 'M' }

/** A commit of the list: a click shows its files (as in the changes above), each opens its diff in that commit. */
function CommitRow({ cwd, c, now }: { cwd: string; c: GitCommit; now: number }) {
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<DiffFile[] | null | 'error'>(null)
  const toggle = () => {
    setOpen(!open)
    if (!open && (!files || files === 'error')) {
      setFiles(null)
      api<{ diff: string }>('GET', `/git/diff${qs({ cwd, rev: c.hash })}`).then((r) => setFiles(parseDiff(r.diff)), () => setFiles('error'))
    }
  }
  return (
    <div className="commit" data-open={open || undefined}>
      <button type="button" className="commit-row" aria-expanded={open} data-tip={c.subject} onClick={toggle}>
        <ChevronRight className="chev" aria-hidden />
        <span className="subject">{c.subject}</span>
        {open && <span className="by">{c.author} · {relTime(c.at, now)} · {shortHash(c.hash)}</span>}
      </button>
      {open && (files === null ? <Skeleton rows={2} /> : files === 'error' ? <p className="muted commit-files">Не удалось получить изменения коммита.</p> : (
        <div className="commit-files">
          <ul className="change-list">
            {files.map((f) => {
              const { dir, name } = splitPath(f.path)
              const Icon = iconOf(f.path)
              const s = DIFF_LETTER[f.status]
              return (
                <li key={f.path} className="change">
                  <div className="change-row" role="button" tabIndex={0} data-tip={`${f.path}: ${STATUS_LABEL[s]}`} data-tip-trunc
                    onClick={() => openTab({ kind: 'diff', cwd, path: f.path, rev: c.hash })}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTab({ kind: 'diff', cwd, path: f.path, rev: c.hash }) } }}>
                    <Icon className="change-icon" aria-hidden />
                    <ChangeName name={name} />
                    {dir && <span className="change-dir"><bdi>{dir}</bdi></span>}
                    <LineCounts added={f.added} removed={f.removed} />
                    <span className="gs" data-s={s} aria-label={STATUS_LABEL[s]}>{gsLetter(s)}</span>
                  </div>
                </li>
              )
            })}
          </ul>
          <button type="button" className="commit-all" onClick={() => openTab({ kind: 'diff', cwd, path: null, rev: c.hash })}><FileDiff aria-hidden />Все изменения коммита</button>
        </div>
      ))}
    </div>
  )
}

/** git.via, saved in the settings at once (the «⋯» menu). */
function saveVia(v: GitVia) {
  return runAction('settings:git-via', 'Сохраняем способ выполнения Git', async () => {
    const saved = await api<Settings>('PUT', '/settings', { git: { via: v } })
    setState((s) => ({ settings: s.settings ? { ...s.settings, git: { ...s.settings.git, via: saved.git.via } } : saved }))
    toast(v === 'agent' ? 'Операции Git выполняет агент' : 'Операции Git выполняет харнес', 'ok')
  })
}

type GitData = ReturnType<typeof useGit>

/** «ПРОИНДЕКСИРОВАНО n» / «ИЗМЕНЕНИЯ n»: collapsible, «＋/− всё» and «Просмотреть всё» in the header. */
function FileGroup({ label, files, total, groupedByFolder, cwd, git, staged = false, stageOn, blocked, onAll, onStage, onDiscard, onDiscardAll }: {
  label: string; files: GitFile[]; total: number; groupedByFolder: boolean; cwd: string; git: GitData; staged?: boolean; stageOn: boolean; blocked: boolean
  onAll: () => void; onStage: (f: GitFile) => void; onDiscard: (f: GitFile) => void; onDiscardAll?: () => void
}) {
  const [open, setOpen] = useState(true)
  const folderKey = `scm-folders:${normPath(cwd)}:${staged ? 'staged' : 'unstaged'}`
  const [expanded, setExpanded] = useState(() => loadDraft<string[]>(folderKey) ?? [])
  const grouped = groupedByFolder ? changedFolders(files) : null
  const toggleFolder = (dir: string) => {
    const next = expanded.includes(dir) ? expanded.filter((d) => d !== dir) : [...expanded, dir]
    setExpanded(next)
    saveDraft(folderKey, next.length ? next : null)
  }
  const rows = (items: GitFile[], showDir: boolean) => (
    <ul className="change-list">
      {items.map((f) => <ChangeRow key={f.path} cwd={cwd} f={f} git={git} staged={staged} stageOn={stageOn} blocked={blocked} showDir={showDir}
        onStage={() => onStage(f)} onDiscard={() => onDiscard(f)} />)}
    </ul>
  )
  return (
    <section className="scm-group">
      <div className="scm-group-head-row">
        <button type="button" className="scm-group-head" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRight className="chev" aria-hidden />{label}<span className="num muted">{total}</span>
        </button>
        <span className="scm-group-actions">
          {stageOn && onDiscardAll && <button type="button" className="icon-btn icon-btn-sm" aria-label="Отменить все изменения" data-tip="Отменить все изменения" disabled={blocked} onClick={onDiscardAll}><RotateCcw /></button>}
          {stageOn && <button type="button" className="icon-btn icon-btn-sm" aria-label={staged ? 'Убрать всё из индекса' : 'Добавить всё в индекс'} data-tip={staged ? 'Убрать всё из индекса' : 'Добавить всё в индекс'} disabled={blocked} onClick={onAll}>{staged ? <Minus /> : <Plus />}</button>}
          <button type="button" className="link" onClick={() => { openTab({ kind: 'diff', cwd, path: null }); setState({ panelOverlay: false }) }}>Просмотреть всё</button>
        </span>
      </div>
      {open && (!files.length ? <p className="muted scm-clean">Файлы не найдены.</p> : grouped ? <ul className="scm-dirs">
        {grouped.map(({ dir, label, files }) => {
          const unfolded = expanded.includes(dir)
          return <li key={dir}>
            <button type="button" className="scm-dir-trigger" aria-expanded={unfolded} aria-label={`${dir || label}: файлов ${files.length}`}
              data-tip={dir || label} onClick={() => toggleFolder(dir)}>
              <ChevronRight className="chev" aria-hidden /><Folder aria-hidden />
              <span className="ellipsis">{label}</span><span className="num muted">{files.length}</span>
            </button>
            {unfolded && rows(files, false)}
          </li>
        })}
      </ul> : rows(files, true))}
    </section>
  )
}

const ICONS: [RegExp, typeof File][] = [[/\.(tsx?|jsx?|java|kt|py|go|rs|cs|sql|sh|ps1)$/i, FileCode], [/\.(json|ya?ml|toml|xml)$/i, FileJson], [/\.(md|txt|adoc)$/i, FileText]]
const iconOf = (path: string) => ICONS.find(([re]) => re.test(path))?.[1] ?? File
const stop = (fn: () => void) => (e: MouseEvent) => { e.stopPropagation(); fn() }

/** A changed file: type icon, name strong + dir muted, +N −M, the coloured status letter; a click opens its diff. */
const pathOrder = new Intl.Collator('ru', { numeric: true })

function ChangeName({ name }: { name: string }) {
  const ending = name.length > 24
    ? /\d+(?:\.[\p{L}\p{N}]{1,7})?$|[-_][\p{L}\p{N}]{1,14}(?:\.[\p{L}\p{N}]{1,7})?$|[A-Z][a-z]+(?:\.[\p{L}\p{N}]{1,7})?$|\.[\p{L}\p{N}]{1,7}$/u.exec(name)?.[0] ?? ''
    : ''
  return <span className="change-name" title={name}><span>{ending ? name.slice(0, -ending.length) : name}</span>{ending && <span>{ending}</span>}</span>
}

function LineCounts({ added, removed }: { added?: number | null; removed?: number | null }) {
  if (!added && !removed) return null
  return <span className="diff-stat num">
    {!!added && <span className="add">+{added}</span>}
    {!!added && !!removed && ' '}
    {!!removed && <span className="del">−{removed}</span>}
  </span>
}

function ChangeRow({ cwd, f, git, staged = false, stageOn = false, blocked = false, showDir = true, onStage, onDiscard }: {
  cwd: string; f: GitFile; git: GitData; staged?: boolean; stageOn?: boolean; blocked?: boolean; showDir?: boolean; onStage?: () => void; onDiscard?: () => void
}) {
  const { dir, name } = splitPath(f.path)
  const diff = git?.files?.find((d) => d.path === f.path)
  const Icon = iconOf(f.path)
  const [menu, setMenu] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const canOpen = useFeature('open-file')
  const sep = cwd.includes('\\') ? '\\' : '/'
  const abs = `${cwd.replace(/[\\/]+$/, '')}${sep}${f.path.replace(/[\\/]/g, sep)}`
  const gone = f.status === 'D' ? { disabled: true, tip: 'Файл удалён в рабочей копии' } : {}
  const items: MenuItem[] = !menu ? [] : [
    { label: 'Просмотреть', icon: <Eye />, onSelect: () => openTab({ kind: 'file', cwd, path: f.path }), ...gone },
    { label: 'Показать изменения', icon: <GitCompare />, onSelect: () => openTab({ kind: 'diff', cwd, path: f.path }) },
    { label: 'Копировать путь', icon: <ClipboardCopy />, divider: true, onSelect: () => copy(abs, 'путь') },
    { label: 'Копировать относительный путь', icon: <ClipboardCopy />, onSelect: () => copy(f.path, 'относительный путь') },
    ...(canOpen ? [
      { label: 'Открыть приложением по умолчанию', icon: <ExternalLink />, divider: true, onSelect: () => openFile(f.path, 'file', cwd), ...gone },
      { label: REVEAL, icon: <FolderOpen />, onSelect: () => openFile(f.path, 'reveal', cwd), ...gone },
    ] : []),
    ...(stageOn && onStage ? [{ label: staged ? 'Убрать из индекса' : 'Добавить в индекс', icon: staged ? <Minus /> : <Plus />, divider: true, onSelect: onStage, disabled: blocked }] : []),
    ...(stageOn && onDiscard ? [{ label: 'Отменить изменения…', icon: <RotateCcw />, danger: true, divider: !onStage, onSelect: onDiscard, disabled: blocked }] : []),
  ]
  const show = () => {
    openTab({ kind: 'diff', cwd, path: f.path })
    setState({ panelOverlay: false })
  }
  return (
    <li className="change">
      <div ref={row} className="change-row" data-file-state={f.status} role="button" tabIndex={0} aria-label={`Показать изменения: ${f.path}`} data-tip={`${f.path}: ${STATUS_LABEL[f.status]}`}
        onClick={show} onContextMenu={(e) => { e.preventDefault(); setMenu(true) }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show() }
          if (isMenuKey(e)) { e.preventDefault(); setMenu(true) }
        }}>
        <Icon className="change-icon" aria-hidden />
        <ChangeName name={name} />
        {showDir && dir && <span className="change-dir" data-deep={dir.split('/').length > 2 || undefined}>
          {dir.includes('/') ? <><span>{dir.slice(0, dir.indexOf('/') + 1)}</span><bdi>{dir.slice(dir.indexOf('/') + 1)}</bdi></> : <bdi>{dir}</bdi>}
        </span>}
        <span className="change-actions">
          <button type="button" className="icon-btn icon-btn-sm" aria-haspopup="menu" aria-expanded={menu} aria-label={`Действия с файлом ${f.path}`} data-tip="Действия с файлом" onClick={stop(() => setMenu(true))}><Ellipsis /></button>
        </span>
        <LineCounts added={f.added !== undefined ? f.added : diff?.added} removed={f.removed !== undefined ? f.removed : diff?.removed} />
        <span className="gs" data-s={f.status} aria-label={STATUS_LABEL[f.status]}>{gsLetter(f.status)}</span>
      </div>
      <Menu anchor={row} open={menu} onClose={() => setMenu(false)} items={items} label={`Файл ${name}`} placement="bottom-end" />
    </li>
  )
}

/**
 * A folder without git (the projects folder): the work happens in worktrees its chats made — the task's worktrees and
 * the ones created by its agents — each with its changes; a click shows that worktree's changes.
 */
function LinkedWorktrees({ cwd }: { cwd: string }) {
  const [pick, setPick] = useState<string | null>(null)
  const activeTab = useStore(activeTabOfView)
  const focus = activeTab?.startsWith('s:') ? activeTab.slice(2) : null
  const { here, messages, list, running, workspaces, seen } = useRelatedWorktrees(cwd, focus)
  const current = list.find((w) => normPath(w.path) === normPath(pick ?? '')) ?? list.find((w) => (w.dirty ?? 0) > 0) ?? list[0]
  const twins = (w: { repo?: string }) => list.filter((x) => x.repo === w.repo).length > 1 // the same project twice: tell them apart by folder
  const seenLine = seen.length > 0 && (
    <p className="muted linked-seen" data-tip={seen.map((r) => r.path).join('\n')}>Смотрит: {[...new Set(seen.map((r) => r.name))].join(', ')}</p>
  )
  // a plain folder (no git, no projects inside): nothing to diff against, so the files its agents changed, by their steps
  const holdsProjects = workspaces.some((w) => w.isGit && normPath(w.path).startsWith(`${normPath(cwd)}/`))
  if (!list.length && !holdsProjects) {
    return (
      <>
        <p className="wpanel-note">В этой папке нет Git. Записанные правки доступны в истории чата.</p>
        <Changes list={messages} sessions={here} cwd={cwd} />
      </>
    )
  }
  if (!list.length) {
    return (
      <div className="wpanel-empty">
        <strong>{running ? 'Пока без изменений' : 'Изменений нет'}</strong>
        {running
          ? <p>Изменения появятся здесь после первой правки в проекте.</p>
          : <p>У чата пока нет связанных рабочих деревьев.</p>}
        {seenLine}
        <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: 'workspace', from: cwd })}>Открыть проект…</button>
      </div>
    )
  }
  return (
    <>
    <div className="wpanel-section">
      <h3>{list.length > 1 ? 'Репозитории этой работы' : 'Репозиторий этой работы'}</h3>
      <ul className="linked-wts">
        {list.map((w) => (
          <li key={w.path} className="linked-wt-li">
            <button type="button" className="linked-wt" data-tip={w.path} aria-pressed={w === current} onClick={() => setPick(w.path)}>
              {/* two lines: the project, then which of its worktrees (a task for develop and a release has two) */}
              <span className="linked-wt-name"><strong className="ellipsis">{w.repo ?? basename(w.path)}</strong><span className="mono muted ellipsis">{twins(w) ? basename(w.path) : w.branch ?? basename(w.path)}</span></span>
              {(w.dirty ?? 0) > 0
                ? <span className="num" data-tip={`${w.dirty} ${plural(w.dirty!, 'изменённый файл', 'изменённых файла', 'изменённых файлов')}`}>±{w.dirty}</span>
                : w.edited ? <span className="muted">правит</span> : <span className="muted">{w.dirty == null ? '' : 'без изменений'}</span>}
            </button>
            <button type="button" className="icon-btn icon-btn-sm" aria-label={`Открыть рабочее дерево ${w.path}`} data-tip="Открыть рабочее дерево (терминал, файлы, новый чат)" onClick={() => { openWorktree(w.path); showPanel('changes') }}><ArrowRight /></button>
          </li>
        ))}
      </ul>
      {seenLine}
    </div>
    {/* its changes, commit and push right in the chat: no leaving the work to look at them */}
    <ChangesTab key={current.path} cwd={current.path} inline />
    </>
  )
}

/**
 * Where this worktree is on the way to a merged PR: Коммит → Push → PR → Влит, the current step lit, and one line on what
 * comes next. Its button only where nothing nearby does it (create the PR, clean up once merged); commit and push are the
 * panel's own primary button right below.
 */
function FlowStrip({ cwd, changed, ahead, upstream, branch, base, pr, prEnabled, onCreatePr }: {
  cwd: string; changed: number; ahead: number; upstream: boolean; branch: string | null | undefined; base: string | null
  pr: { state: 'open' | 'merged' | 'declined'; reviewers?: unknown[] } | null; prEnabled: boolean; onCreatePr: () => void
}) {
  // a primitive per selector: a new object from a store selector re-renders forever (React #185)
  const wsId = useStore((s) => Object.entries(s.worktrees).find(([, list]) => list.some((w) => normPath(w.path) === normPath(cwd)))?.[0] ?? null)
  const isMain = useStore((s) => Object.values(s.worktrees).flat().some((w) => !!w.main && normPath(w.path) === normPath(cwd)))
  const place = wsId ? { ws: wsId, main: isMain } : null
  const st = flowState({ changed, ahead, upstream, onBase: !!branch && branch === base, pr, prEnabled })
  if (!branch || !st) return null // the base branch at rest: nothing to walk through
  const cleanup = place && !place.main ? { label: 'Убрать дерево…', run: () => openDialog({ kind: 'wt-delete', workspaceId: place.ws, path: cwd }) } : undefined
  const next: { text: string; action?: { label: string; run: () => void } } = {
    // review first: the diff is one click away, the commit button right below does the rest
    commit: { text: `проверить ${changed} ${plural(changed, 'файл', 'файла', 'файлов')} и закоммитить` },
    push: { text: ahead ? `отправить ${ahead} ${plural(ahead, 'коммит', 'коммита', 'коммитов')} в origin` : 'отправить ветку в origin' },
    pushed: { text: 'всё отправлено' },
    'create-pr': { text: 'открыть пулл-реквест', action: { label: 'Создать PR', run: onCreatePr } },
    'pr-off': { text: 'открыть PR (PR-интеграция не настроена)', action: { label: 'Настроить', run: openPrSettings } },
    review: { text: (pr?.reviewers?.length ?? 0) > 0 ? 'дождаться ревью и вливания' : 'назначить ревьюеров и дождаться вливания' },
    merged: cleanup ? { text: 'PR влит, рабочее дерево больше не нужно', action: cleanup } : { text: 'PR влит' },
    declined: { text: 'PR отклонён: поправить и создать заново' },
  }[st.next]
  const steps = st.steps
  return (
    <div className="flow" aria-label="Путь до вливания">
      <ol className="flow-steps">
        {steps.map((s) => <li key={s.label} data-state={s.state}>{s.label}</li>)}
      </ol>
      <div className="flow-next">
        <span><span className="muted">Дальше:</span> {next.text}</span>
        {next.action && <button type="button" className="btn btn-sm" onClick={next.action.run}>{next.action.label}</button>}
      </div>
    </div>
  )
}
