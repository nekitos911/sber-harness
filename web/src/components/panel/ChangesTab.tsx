import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Layers, ChevronDown, ChevronRight, ClipboardCopy, Ellipsis, ExternalLink, Eye, File, FileCode, FileDiff, FileJson, FileText, Folder, FolderOpen, GitBranch, GitCompare, GitPullRequest, List, ListTree, Minus, Plus, RotateCcw, Search, Sparkles } from 'lucide-react'
import { api, qs } from '../../api'
import { getState, openDialog, openTab, showPanel, openTask, setState, toast, useFeature, useStore, wtKey } from '../../store'
import { normPath, plural, relTime, shortHash } from '../../lib/format'
import { loadDraft, saveDraft } from '../../lib/draft'
import { gsLetter, refreshGit, splitPath, useGit, useGitPushes, useGitWatch } from '../../lib/git'
import { parseDiff, type DiffFile } from '../../lib/diff'
import { useNow } from '../../lib/useNow'
import type { GitCommit, GitFile, GitSuggest, Settings } from '../../types'
import { Button, Disclosure, isMenuKey, Menu, MenuButton, Segmented, type MenuItem } from '../ui'
import { openPrSettings, usePr } from '../../lib/pr'
import { Skeleton } from '../bits'
import { CommitSuggestion, GenerateStatus, useCommitAdvice, useGenerate, type Generated } from '../GenerateMessage'
import { AgentGitLine } from '../AgentGit'
import { currentVia, gitAction, gitActionKey, type GitVia } from '../../lib/agentGit'
import { runAction, useActionJob } from '../../lib/jobs'
import { BranchPicker } from '../pickers/BranchPicker'
import { copy, openFile, openFolder, REVEAL } from '../WorktreeMenu'
import { changedFolders, changesByKind } from '../../lib/changedFolders'
import { CompareOrigin } from './CompareOrigin'
import { flowState } from '../../lib/flow'
import { PanelRows } from './PanelRows'
import { groupStats, orderedChanges } from './changeOrder'
import { TeamTrees } from './TeamTrees'
import { CommitScope, type CommitPreview } from './CommitScope'

// what the agent wrote per change set: a remount (tab switch, panel toggle) shows it again without a new run
const generatedCache = new Map<string, { title: string; body: string }>()

const STATUS_LABEL: Record<GitFile['status'], string> = { M: 'изменён', A: 'добавлен', D: 'удалён', R: 'переименован', '?': 'новый, не в git', U: 'конфликт' }
const TITLE_MAX = 72
const isNewFile = (f: GitFile) => f.status === '?' || f.status === 'A'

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
  const compareOn = useFeature('git-compare')
  const git = useGit(cwd)
  const pushes = useGitPushes(cwd)
  const autoFetch = useStore(st => st.settings?.git.autoFetch === 'active')
  const lastPush = useRef({ cwd, pushes })
  const [choice, setChoice] = useState<{ cwd: string; preview: CommitPreview; andPush: boolean; message: string; staged: boolean } | null>(null)
  useEffect(() => { setChoice(null) }, [cwd])
  const preparing = useRef(false)
  const discardRequest = useRef<AbortController | null>(null)
  useEffect(() => () => discardRequest.current?.abort(), [cwd])
  const projectFolder = useStore(st => st.workspaces.some(ws => !ws.isGit && wtKey(ws.path) === wtKey(cwd)))
  useGitWatch(inline ? cwd : null) // a worktree shown inside a folder chat: App watches only the view's own folder
  const now = useNow()
  const pr = usePr(prEnabled && prSupported ? cwd : null)
  const [suggest, setSuggest] = useState<GitSuggest | null>(null)
  const [logRetry, setLogRetry] = useState(0)
  const [logError, setLogError] = useState(false)
  const [log, setLog] = useState<GitCommit[] | null>(null)
  const draftKey = `commit:${normPath(cwd)}`
  const [saved] = useState(() => loadDraft<{ title: string; body: string }>(draftKey)) // typed before a reload
  const [msg, setMsg] = useState(saved ? join(saved) : '')
  const touched = useRef(!!saved) // once the user edits, prefill never overwrites their text
  const generated = useRef(false) // the box holds the agent's text: the template prefill no longer replaces it
  const gen = useGenerate(cwd, 'commit')
  const showAdvice = useCommitAdvice(cwd)
  const [advice, setAdvice] = useState<Generated['commitAdvice']>()
  const gitJob = useActionJob(gitActionKey(cwd))
  const [operationError, setOperationError] = useState('')
  const agentRunning = useStore((s) => s.agentGit[wtKey(cwd)]?.status === 'running')
  const busy = (!!gitJob && !gitJob.error) || agentRunning
  const gitBlocked = busy || !!gitJob?.error
  const groupModeKey = `scm-grouped:${normPath(cwd)}`
  const [grouping, setGrouping] = useState(() => {
    const saved = loadDraft<boolean | 'kind'>(groupModeKey)
    return saved === true ? 'folders' : saved === 'kind' ? 'kind' : 'list'
  })
  const [query, setQuery] = useState<string | null>(null) // null = the search field is closed
  const searchRef = useRef<HTMLButtonElement>(null)
  const [showExcluded, setShowExcluded] = useState(false)
  const [collapsedAt, setCollapsedAt] = useState('')
  const [menu, setMenu] = useState<'more' | 'split' | null>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const splitRef = useRef<HTMLButtonElement>(null)
  const commitsKey = `commits:open:${normPath(cwd)}`
  const [commitsOpen, setCommitsOpenState] = useState(() => loadDraft<boolean>(commitsKey) ?? true)
  const setCommitsOpen = (v: boolean) => { setCommitsOpenState(v); saveDraft(commitsKey, v) }

  const status = git?.status ?? null
  const filesSig = useMemo(() => status?.files.map((f) => f.status + f.path).join('|') ?? '', [status])
  const branch = status?.branch
  const ready = !!status

  // Refetch the prefill and log when the change set or branch changes, not on every status object.
  useEffect(() => {
    if (!ready) return
    const request = new AbortController()
    const opts = { signal: request.signal }
    const timer = window.setTimeout(() => {
      api<GitSuggest>('GET', `/git/suggest${qs({ cwd })}`, undefined, opts).then((s) => {
        if (request.signal.aborted || (s.branch && s.branch !== branch)) return
        setSuggest({ ...s, branch: s.branch ?? branch ?? null })
        if (!touched.current && !generated.current) setMsg(join(s.commit))
      }, () => undefined)
      setLogError(false)
      api<GitCommit[]>('GET', `/git/log${qs({ cwd, n: 12 })}`, undefined, opts).then((l) => { if (!request.signal.aborted) setLog(l) }, () => { if (!request.signal.aborted) setLogError(true) })
    }, 50)
    return () => { window.clearTimeout(timer); request.abort() }
  }, [cwd, filesSig, branch, ready, logRetry, pushes])

  // The change set: sorted paths with their status and the diff stat. The ✨ message belongs to one change set.
  const { files, service, staged, unstaged, stagedStats, unstagedStats, statSig } = useMemo(() => {
    const fallback = new Map(git?.files?.map(f => [f.path, f]))
    const all = (status?.files ?? []).map(f => {
      const diff = fallback.get(f.path)
      if (!diff) return f
      return { ...f, added: f.added === undefined ? diff.added : f.added, removed: f.removed === undefined ? diff.removed : f.removed }
    })
    const files = orderedChanges(all.filter(f => !f.service))
    const staged = stageOn ? files.filter(f => f.staged) : []
    const unstaged = stageOn ? files.filter(f => !f.staged) : files
    const mixed = staged.length && unstaged.length
    const total = { ...status?.totals, partial: files.some(f => f.x === '?' && f.added == null) }
    return {
      files, service: all.filter(f => f.service),
      staged, unstaged,
      stagedStats: mixed ? groupStats(staged) : total,
      unstagedStats: mixed ? groupStats(unstaged) : total,
      statSig: files.map(f => `${f.status}${f.path}:${f.added}/${f.removed}`).join('|'),
    }
  }, [status, git?.files, stageOn])
  const changeSig = `${normPath(cwd)}|${statSig}|${status?.totals?.added}/${status?.totals?.removed}`
  const indexSig = useMemo(() => JSON.stringify(files.map(f => [f.path, f.x, f.y, f.staged])), [files])
  useEffect(() => {
    setAdvice(undefined)
    gen.cancel()
  }, [changeSig, indexSig, branch, gen.cancel])
  const hasChanges = files.length > 0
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
    setAdvice(undefined)
    const r = await gen.run()
    if (!r || touched.current) return // never over what the person typed meanwhile
    if (showAdvice) setAdvice(r.commitAdvice)
    generatedCache.set(changeSig, { title: r.title, body: r.body })
    generatedSig.current = changeSig
    generated.current = true
    setMsg(join(r))
  }

  if (git?.error) return <>
    {(!projectFolder || inline) && <div className="wpanel-note" role="status">Не удалось прочитать Git. {git.error}
      <button type="button" className="link-btn" onClick={() => void refreshGit(cwd, true)}>Проверить снова</button></div>}
    {!inline && <TeamTrees cwd={cwd} section="changes" />}
  </>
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

  const { title } = split(msg)
  const via = currentVia()

  // staged: only what is in the index; push: then push (one request, the agent too)
  const submitCommit = async (message: string, stagedMode: boolean, andPush: boolean, snapshot: string, paths?: string[]) => {
    if (gitBlocked) throw new Error('В этом дереве уже выполняется операция Git.')
    // through the agent (git.via «agent»): its hooks and skills run; the line under the button follows it
    const res = await gitAction<{ hash: string; push?: { summary?: string; output?: string } }>(cwd, 'commit',
      { message, staged: stagedMode, snapshot, ...(paths && { paths }), ...(andPush ? { push: true } : {}) }, via, committed,
      paths ? message => { throw new Error(message) } : setOperationError)
    if (!res && paths) throw new Error('Операция недоступна. Проверьте состояние Git.')
    if (!res || res === 'agent') return
    toast(`Закоммичено ${shortHash(res.hash)}${res.push ? ` · ${res.push.summary || 'отправлено'}` : ''}`, 'ok')
    committed()
    refreshGit(cwd)
  }
  const commit = async (andPush = false) => {
    if (preparing.current || gitBlocked || !title) return
    setOperationError('')
    preparing.current = true
    try {
      const message = join(split(msg))
      const preview = await api<CommitPreview>('POST', '/git/commit-preview', { cwd })
      if (preview.requiresSelection) setChoice({ cwd, preview, andPush, message, staged: !!staged.length })
      else await submitCommit(message, !!staged.length, andPush, preview.snapshot)
    } catch (error) { setOperationError('Не удалось подготовить коммит. ' + (error instanceof Error ? error.message : 'Проверьте состав изменений.')) }
    finally { preparing.current = false }
  }
  const push = async () => {
    if (gitBlocked) return
    setOperationError('')
    const res = await gitAction<{ summary?: string; output?: string }>(cwd, 'push', {}, via, undefined, setOperationError)
    if (!res || res === 'agent') return
    // «Новая ветка feature/T-2 в origin»; git's own words in the toast's details only
    toast(res.summary || res.output?.trim().split('\n').pop() || 'Отправлено', 'ok')
    refreshGit(cwd)
  }
  // paths, or every change at once ({ all: true }: «Добавить всё в индекс» / «Убрать всё из индекса»)
  const stage = (paths: string[] | 'all', on: boolean) => {
    if (gitBlocked) return
    setOperationError('')
    return runAction(gitActionKey(cwd), on ? 'Добавляем в индекс' : 'Убираем из индекса', async () => {
      await api('POST', `/git/${on ? 'stage' : 'unstage'}`, paths === 'all' ? { cwd, all: true } : { cwd, paths }, { timeoutMs: 30000 })
      await refreshGit(cwd)
      toast(on ? 'Файлы добавлены в индекс' : 'Файлы убраны из индекса', 'ok')
    }, { onError: setOperationError })
  }
  const discardPaths = async (paths: string[], snapshot: string) => {
    const ok = await runAction(gitActionKey(cwd), 'Отменяем изменения', async () => {
      await api('POST', '/git/discard', { cwd, paths, confirm: true, snapshot })
      refreshGit(cwd)
      toast('Изменения отменены', 'ok')
      return true
    }, { inline: true, confirmOutcome: true, onError: (message) => { throw new Error(message) } })
    return ok === true
  }
  const confirmDiscard = async (list: GitFile[], title: string, text: string, ok: string) => {
    if (gitBlocked) return
    const paths = list.map(f => f.path)
    const request = new AbortController()
    discardRequest.current = request
    setOperationError('')
    await runAction(gitActionKey(cwd), 'Проверяем файлы', async () => {
      const { snapshot, files } = await api<{ snapshot: string; files: GitFile[] }>('POST', '/git/discard-preview',
        { cwd, paths }, { signal: request.signal })
      if (request.signal.aborted || getState().dialog) return
      if (!snapshot || files.length !== list.length || files.some((f, i) =>
        f.path !== list[i].path || f.x !== list[i].x || f.y !== list[i].y)) {
        void refreshGit(cwd)
        throw new Error('Состояние файлов изменилось. Проверьте список перед отменой.')
      }
      openDialog({ kind: 'confirm', title, text, danger: true, ok, wait: true, onConfirm: () => discardPaths(paths, snapshot) })
    }, { inline: true, onError: message => { if (!request.signal.aborted) setOperationError(message) } })
  }
  const discard = (f: GitFile) => void confirmDiscard([f], `Отменить изменения в ${splitPath(f.path).name}?`,
    isNewFile(f) ? `Новый файл ${f.path} будет удалён.` : `Изменения в ${f.path} будут потеряны.`, 'Отменить изменения')
  // a group's «↶» (as in Orca): new files are deleted, changed ones go back to the last commit
  const discardAll = (list: GitFile[], excluded = false) => {
    const fresh = list.filter(isNewFile).length
    const removeOnly = fresh === list.length
    const action = removeOnly ? 'Удалить файлы' : 'Сбросить изменения'
    const scope = excluded ? 'Исключены из коммита' : 'Изменения'
    const text = [fresh && `Новые файлы будут удалены: ${fresh}.`, list.length - fresh && `Изменённые файлы вернутся к последнему коммиту: ${list.length - fresh}.`].filter(Boolean).join(' ')
    void confirmDiscard(list, `${action} из группы «${scope}» (${list.length})?`, text, action)
  }
  const createPr = () => openDialog({ kind: 'pr', cwd, base: suggest?.pr.base ?? undefined })

  // the primary action follows the state: commit the selection, everything, or push what is ahead
  // a branch never pushed (no upstream) is published by the main button too — not hidden under the arrow
  const confirmedBase = suggest && suggest.branch === branch ? suggest.pr.base : null
  const unpublished = !status.upstream && !!branch && !!confirmedBase && branch !== confirmedBase
  const mode: 'selected' | 'all' | 'push' = staged.length ? 'selected' : files.length || (!status.ahead && !unpublished) ? 'all' : 'push'
  const primaryLabel = busy ? 'Выполняется…' : mode === 'push' ? (unpublished ? 'Опубликовать ветку' : `Push ↑${status.ahead}`) : 'Коммит'
  const blockedReason = gitJob?.error ? 'Сначала проверьте результат операции.' : busy ? (gitJob?.step || 'Выполняется операция Git.')
    : gen.running ? 'Готовится сообщение коммита.' : mode !== 'push' && !title ? 'Введите сообщение коммита.' : null
  const primaryDisabled = !!blockedReason || (mode !== 'push' && !files.length)
  const showPrimary = !!(files.length || mode === 'push' || busy || gitJob?.error)
  const primary = () => (mode === 'push' ? void push() : void commit())
  const splitItems: MenuItem[] = [
    { label: 'Закоммитить и отправить', disabled: primaryDisabled || !files.length, tip: blockedReason ?? (!files.length ? 'Нет изменений для коммита.' : undefined), onSelect: () => void commit(true) },
    { label: 'Только push', disabled: gitBlocked, onSelect: () => void push() },
    { label: 'Создать PR', disabled: gitBlocked || !prEnabled, tip: !prEnabled ? 'Не настроена PR-интеграция' : undefined, onSelect: createPr },
    ...(stageOn ? [
      { label: 'Добавить всё в индекс', divider: true, disabled: gitBlocked || !unstaged.length, tip: gitBlocked ? blockedReason ?? undefined : !unstaged.length ? 'Все изменения уже в индексе' : undefined, onSelect: () => void stage('all', true) },
      { label: 'Убрать всё из индекса', disabled: gitBlocked || !staged.length, tip: gitBlocked ? blockedReason ?? undefined : !staged.length ? 'Индекс пуст' : undefined, onSelect: () => void stage('all', false) },
    ] : []),
  ]
  const prInfo = pr && typeof pr === 'object' && 'index' in pr ? pr : null
  const next = confirmedBase && branch && flowState({ changed: files.length, ahead: status.ahead, upstream: !!status.upstream,
    onBase: branch === confirmedBase, pr: prInfo, prEnabled })?.next
  const cleanup = menu === 'more' && next === 'merged' && Object.entries(getState().worktrees)
    .find(([, trees]) => trees.some(w => !w.main && normPath(w.path) === normPath(cwd)))
  const moreItems: MenuItem[] = [
    ...(!prEnabled ? [{ label: 'Настроить PR-интеграцию', onSelect: openPrSettings }] : []),
    ...(cleanup ? [{ label: 'Убрать дерево…', onSelect: () => openDialog({ kind: 'wt-delete', workspaceId: cleanup[0], path: cwd }) }] : []),
    { label: 'Обновить', onSelect: () => refreshGit(cwd, true) },
    ...(!showPrimary ? splitItems.filter(item => !item.disabled) : []),
    ...(service.length ? [{ label: showExcluded ? 'Скрыть исключённые файлы' : `Показать исключённые файлы (${service.length})`, onSelect: () => setShowExcluded(!showExcluded) }] : []),
    { label: 'Просмотреть весь дифф', disabled: !files.length, tip: !files.length ? 'Нет изменений для просмотра' : undefined, onSelect: () => openTab({ kind: 'diff', cwd, path: null }) },
    { label: 'Открыть папку', onSelect: () => openFolder(cwd) },
    ...(via ? [
      { label: `${via === 'agent' ? '✓ ' : ''}Через агента`, divider: true, actionKey: 'settings:git-via', hint: 'работают хуки и навыки GigaCode', onSelect: () => void saveVia('agent') },
      { label: `${via === 'harness' ? '✓ ' : ''}Напрямую`, actionKey: 'settings:git-via', hint: 'git из harness', onSelect: () => void saveVia('harness') },
    ] : []),
  ]
  const q = query?.trim().toLowerCase() ?? ''
  const match = (f: GitFile) => !q || f.path.toLowerCase().includes(q)
  const totals = status.totals
  const visibleService = service.filter(match)
  const taskKey = suggest?.taskId ? suggest.key ?? suggest.taskId : null
  const reviewKey = JSON.stringify([cwd, branch, status.upstream, indexSig, filesSig, pushes])
  const foldCommit = collapsedAt === reviewKey && !msg && !gen.running && !busy && !choice && !gitJob?.error

  return (
    <div className="scm">
      {operationError && <div className="wpanel-note" role="status">{operationError} <button type="button" className="link-btn" onClick={() => setOperationError('')}>Скрыть</button></div>}
      {choice?.cwd === cwd && <CommitScope key={choice.preview.snapshot} preview={choice.preview} cwd={cwd} initialStaged={choice.staged} andPush={choice.andPush}
        close={() => setChoice(null)} onChoose={(paths, stagedMode, snapshot) => submitCommit(choice.message, stagedMode, choice.andPush, snapshot, paths)} />}
      {(prInfo || taskKey) && <div className="scm-head">
        {prInfo && <a className="btn btn-sm" href={prInfo.url} target="_blank" rel="noreferrer noopener" data-tip={prInfo.title}><GitPullRequest />PR #{prInfo.index}{prInfo.state === 'merged' ? ' · влит' : prInfo.state === 'declined' ? ' · отклонён' : ''}</a>}
        {taskKey && suggest?.taskId && <button type="button" className="chip chip-mono" data-tip="Открыть задачу" onClick={() => openTask(suggest.taskId!)}>{taskKey}</button>}
      </div>}

      {(inline || !hasChanges && !!totals && (totals.added > 0 || totals.removed > 0)) && <div className="scm-branch">
        {inline && <BranchPicker cwd={cwd} branch={branch} placement="bottom-start" label="Сменить ветку">
          <GitBranch aria-hidden /><span className="mono ellipsis">{branch ?? 'HEAD'}</span><ChevronDown aria-hidden />
        </BranchPicker>}
        {!hasChanges && totals && (totals.added > 0 || totals.removed > 0) && (
          <LineCounts added={totals.added} removed={totals.removed} />
        )}
      </div>}
      {(logError || !!log?.length) && <CompareOrigin key={reviewKey} cwd={cwd} status={status} blocked={gitBlocked} enabled={compareOn} base={confirmedBase}
        afterPush={() => {
          const previous = lastPush.current
          lastPush.current = { cwd, pushes }
          return autoFetch && previous.cwd === cwd && previous.pushes !== pushes
        }}
        onAlign={available => setCollapsedAt(available ? reviewKey : '')} />}

      {!!status.files.length && <div className="scm-local">
        <button type="button" className="scm-diff-row" onClick={() => {
          openTab({ kind: 'diff', cwd, path: null })
          setState({ panelOverlay: false })
        }}><FileDiff aria-hidden />Дифф правок<ChevronRight aria-hidden /></button>
        {!!staged.length && <span>К коммиту подготовлено {staged.length} {plural(staged.length, 'файл', 'файла', 'файлов')}</span>}
      </div>}

      {foldCommit && hasChanges && <button type="button" className="scm-show-commit" onClick={() => setCollapsedAt('')}>
        <ChevronRight aria-hidden />Создать коммит
      </button>}
      {hasChanges && !foldCommit && <>
        <div className="scm-message" data-generating={gen.running || undefined}>
          <textarea className="textarea" aria-label="Сообщение коммита" placeholder="Сообщение коммита" rows={3} value={msg} disabled={gen.running} onChange={(e) => edit(e.target.value)}
            data-busy={gen.running || undefined}
            data-suggested-commit={!touched.current && !generated.current && suggest?.commit && suggest.branch === branch && msg === join(suggest.commit) ? msg : undefined}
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
        {showAdvice && advice && <CommitSuggestion advice={advice} />}
      </>}

      {hasChanges && (staged.length > 0 || service.length > 0) && <div className="scm-commit-scope">
        <span>{staged.length ? `В индексе: ${staged.length} из ${files.length}` : `Доступно для коммита: ${files.length}`}
          {service.length > 0 && ` · исключено: ${service.length}`}</span>
        {staged.some(f => f.y !== ' ') && <span>Правки после индексации останутся.</span>}
      </div>}
      {showPrimary && !foldCommit && <div className="split-btn">
        <Button size="sm" variant={primaryDisabled ? 'secondary' : 'primary'} busy={busy} disabled={primaryDisabled} onClick={primary}>{primaryLabel}</Button>
        <button ref={splitRef} type="button" className={'btn btn-sm split-more' + (primaryDisabled ? '' : ' btn-primary')} aria-label="Другие действия" aria-expanded={menu === 'split'} disabled={!!busy}
          onClick={() => setMenu(menu === 'split' ? null : 'split')}><ChevronDown /></button>
        <Menu anchor={splitRef} open={menu === 'split'} onClose={() => setMenu(null)} items={splitItems} label="Коммит и отправка" placement="bottom-end" />
      </div>}
      {showPrimary && !foldCommit && blockedReason && <p className="scm-disabled-reason" role="status">{blockedReason}</p>}
      <AgentGitLine cwd={cwd} />
      <div className="scm-list-view" role="group" aria-label="Действия со списком файлов">
        {files.length ? <span className="scm-summary">Файлы</span> : <span className="scm-summary">
          {!service.length && log?.length !== 0 && <Check aria-hidden />}
          {service.length ? 'Только исключённые файлы' : log?.length === 0 && !logError ? 'Новый репозиторий' : 'Локальных изменений нет'}
        </span>}
        <span className="grow" />
        {files.length > 0 && <Segmented size="sm" label="Вид изменённых файлов" value={grouping} options={[
          { value: 'list', label: <><List aria-hidden /><span className="sr-only">Список</span></>, hint: 'Список' },
          { value: 'folders', label: <><ListTree aria-hidden /><span className="sr-only">По папкам</span></>, hint: 'По папкам' },
          { value: 'kind', label: <><Layers aria-hidden /><span className="sr-only">По типу</span></>, hint: 'По типу файлов' },
        ]} onChange={(v) => { setGrouping(v); saveDraft(groupModeKey, v === 'folders' ? true : v === 'kind' ? 'kind' : null) }} />}
        {(hasChanges || query !== null) && <button ref={searchRef} type="button" className="icon-btn icon-btn-sm" aria-label="Искать файл" aria-pressed={query !== null} data-tip="Искать в изменённых файлах" onClick={() => setQuery(query === null ? '' : null)}><Search /></button>}
        <button ref={moreRef} type="button" className="icon-btn icon-btn-sm" aria-label="Ещё" aria-expanded={menu === 'more'} onClick={() => setMenu(menu === 'more' ? null : 'more')}><Ellipsis /></button>
        <Menu anchor={moreRef} open={menu === 'more'} onClose={() => setMenu(null)} items={moreItems} label="Изменения" placement="bottom-end" />
      </div>

      {query !== null && (
        <input className="input scm-search" autoFocus placeholder="Найти файл" aria-label="Найти в изменённых файлах" value={query}
          onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => {
            if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
            e.preventDefault()
            setQuery(null)
            searchRef.current?.focus()
          }} />
      )}
      {!status.files.length && log?.length === 0 && !logError && <div className="scm-first">
        <p>Добавьте файл в папку проекта, чтобы создать первый коммит.</p>
        {!inline && <Button size="sm" icon={<FolderOpen />} onClick={() => showPanel('files')}>Открыть файлы</Button>}
      </div>}
      {staged.length > 0 && (
        <FileGroup label="Проиндексировано" query={q} files={q ? staged.filter(match) : staged} total={staged.length} grouping={q ? 'list' : grouping} cwd={cwd} staged stageOn={stageOn} blocked={gitBlocked}
          stats={stagedStats}
          onAll={() => void stage('all', false)} onStage={(f) => void stage([f.path], false)} onDiscard={discard} />
      )}
      {unstaged.length > 0 && (
        <FileGroup label="Изменения" query={q} files={q ? unstaged.filter(match) : unstaged} total={unstaged.length} grouping={q ? 'list' : grouping} cwd={cwd} stageOn={stageOn} blocked={gitBlocked}
          stats={unstagedStats}
          onAll={() => void stage('all', true)} onStage={(f) => void stage([f.path], true)} onDiscard={discard} onDiscardAll={() => discardAll(unstaged)} />
      )}
      {(showExcluded || q) && visibleService.length > 0 && (
        <Disclosure className="service-files" summary={<>Исключены из коммита <span className="num muted">{visibleService.length}</span></>}
          actions={stageOn && <MenuButton className="icon-btn-sm" label="Действия с исключёнными файлами" icon={<Ellipsis />} placement="bottom-end"
            items={[{ label: visibleService.every(isNewFile) ? 'Удалить новые файлы…' : 'Сбросить изменения в файлах…', danger: true, disabled: gitBlocked, onSelect: () => discardAll(visibleService, true) }]} />}>
          <p className="muted scm-clean">Файлы исключены правилом <code>git.excludeFromCommit</code>.</p>
          <ul className="change-list"><PanelRows list items={visibleService}>{(f) => <ChangeRow key={f.path} cwd={cwd} f={f} stageOn={stageOn} blocked={gitBlocked} onDiscard={() => discard(f)} />}</PanelRows></ul>
        </Disclosure>
      )}

      {logError ? <p role="status" className="scm-clean">Не удалось загрузить коммиты. <button className="link-btn" type="button" onClick={() => setLogRetry(v => v + 1)}>Повторить</button></p> : log?.length !== 0 && <section className="scm-group">
        <button type="button" className="scm-group-head" aria-expanded={commitsOpen} onClick={() => setCommitsOpen(!commitsOpen)}>
          <ChevronRight className="chev" aria-hidden />Последние коммиты{log && <span className="num muted">{log.length}</span>}
        </button>
        {commitsOpen && (log === null ? <Skeleton rows={3} /> : (
          <div>
            {log.map((c) => <CommitRow key={`${cwd}:${c.hash}`} cwd={cwd} c={c} now={now} />)}
          </div>
        ))}
      </section>}
    </div>
  )
}

const DIFF_LETTER: Record<DiffFile['status'], GitFile['status']> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', binary: 'M' }

/** A commit of the list: a click shows its files (as in the changes above), each opens its diff in that commit. */
function CommitRow({ cwd, c, now }: { cwd: string; c: GitCommit; now: number }) {
  const [open, setOpen] = useState(false)
  type CommitFile = Pick<DiffFile, 'path' | 'status' | 'added' | 'removed'>
  const [files, setFiles] = useState<CommitFile[] | null | 'error'>(null)
  useEffect(() => {
    if (!open || files !== null) return
    const request = new AbortController()
    api<{ files?: CommitFile[]; diff?: string }>('GET', `/git/diff${qs({ cwd, rev: c.hash, summary: 'files' })}`, undefined, { signal: request.signal })
      .then(result => {
        if (!request.signal.aborted) setFiles(result.files ?? (typeof result.diff === 'string' ? parseDiff(result.diff) : 'error'))
      },
        () => { if (!request.signal.aborted) setFiles('error') })
    return () => request.abort()
  }, [open, files, cwd, c.hash])
  const toggle = () => {
    if (!open && files === 'error') setFiles(null)
    setOpen(!open)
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
            <PanelRows list items={files}>{(f) => {
              const { dir, name } = splitPath(f.path)
              const Icon = iconOf(f.path)
              const s = DIFF_LETTER[f.status]
              return (
                <li key={f.path} className="change">
                  <div className="change-row" data-file-state={s} role="button" tabIndex={0} data-tip={`${f.path}: ${STATUS_LABEL[s]}`} data-tip-trunc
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
            }}</PanelRows>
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

/** «ПРОИНДЕКСИРОВАНО n» / «ИЗМЕНЕНИЯ n»: collapsible, «＋/− всё» and «Просмотреть всё» in the header. */
function FileGroup({ label, query, files, total, stats, grouping, cwd, staged = false, stageOn, blocked, onAll, onStage, onDiscard, onDiscardAll }: {
  stats: { added?: number; removed?: number; partial: boolean }
  label: string; query: string; files: GitFile[]; total: number; grouping: string; cwd: string; staged?: boolean; stageOn: boolean; blocked: boolean
  onAll: () => void; onStage: (f: GitFile) => void; onDiscard: (f: GitFile) => void; onDiscardAll?: () => void
}) {
  const [unfolded, setUnfolded] = useState(true)
  // A search can be folded independently. Clearing it restores the original file group.
  const [foldedQuery, setFoldedQuery] = useState('')
  useEffect(() => { setFoldedQuery('') }, [query])
  const open = query ? foldedQuery !== query : unfolded
  const toggle = () => query ? setFoldedQuery(open ? query : '') : setUnfolded(!open)
  const folderKey = `scm-folders:${normPath(cwd)}:${staged ? 'staged' : 'unstaged'}`
  const [expanded, setExpanded] = useState(() => loadDraft<string[]>(folderKey) ?? [])
  const grouped = useMemo(() => grouping === 'kind' ? changesByKind(files) : grouping === 'folders' ? changedFolders(files) : null, [grouping, files])
  const toggleFolder = (dir: string) => {
    const next = expanded.includes(dir) ? expanded.filter((d) => d !== dir) : [...expanded, dir]
    setExpanded(next)
    saveDraft(folderKey, next.length ? next : null)
  }
  const rows = (items: GitFile[], showDir: boolean) => (
    <ul className="change-list">
      <PanelRows list items={items}>{(f) => <ChangeRow key={f.path} cwd={cwd} f={f} staged={staged} stageOn={stageOn} blocked={blocked} showDir={showDir}
        onStage={() => onStage(f)} onDiscard={() => onDiscard(f)} />}</PanelRows>
    </ul>
  )
  return (
    <section className="scm-group">
      <div className="scm-group-head-row">
        <button type="button" className="scm-group-head" aria-expanded={open} onClick={toggle}>
          <ChevronRight className="chev" aria-hidden />{label}<span className="num muted">{query ? `${files.length} из ${total}` : total}</span>
          {!query && <LineCounts {...stats} />}
        </button>
        <span className="scm-group-actions">
          {stageOn && onDiscardAll && <button type="button" className="icon-btn icon-btn-sm" aria-label="Отменить все изменения" data-tip="Отменить все изменения" disabled={blocked} onClick={onDiscardAll}><RotateCcw /></button>}
          {stageOn && <button type="button" className="icon-btn icon-btn-sm" aria-label={staged ? 'Убрать всё из индекса' : 'Добавить всё в индекс'} data-tip={staged ? 'Убрать всё из индекса' : 'Добавить всё в индекс'} disabled={blocked} onClick={onAll}>{staged ? <Minus /> : <Plus />}</button>}
          <button type="button" className="icon-btn icon-btn-sm" aria-label="Просмотреть весь дифф" data-tip="Просмотреть весь дифф" onClick={() => { openTab({ kind: 'diff', cwd, path: null }); setState({ panelOverlay: false }) }}><FileDiff /></button>
        </span>
      </div>
      {open && (!files.length ? <p className="muted scm-clean">Файлы не найдены.</p> : grouped ? <ul className="scm-dirs">
        <PanelRows list items={grouped}>{({ dir, label, files }) => {
          const unfolded = expanded.includes(dir)
          return <li key={dir}>
            <button type="button" className="scm-dir-trigger" aria-expanded={unfolded} aria-label={`${dir || label}: файлов ${files.length}`}
              data-tip={dir || label} onClick={() => toggleFolder(dir)}>
              <ChevronRight className="chev" aria-hidden /><Folder aria-hidden />
              <span className="ellipsis">{label}</span><span className="num muted">{files.length}</span>
            </button>
            {unfolded && rows(files, grouping === 'kind')}
          </li>
        }}</PanelRows>
      </ul> : rows(files, true))}
    </section>
  )
}

const ICONS: [RegExp, typeof File][] = [[/\.(tsx?|jsx?|java|kt|py|go|rs|cs|sql|sh|ps1)$/i, FileCode], [/\.(json|ya?ml|toml|xml)$/i, FileJson], [/\.(md|txt|adoc)$/i, FileText]]
const iconOf = (path: string) => ICONS.find(([re]) => re.test(path))?.[1] ?? File

/** A changed file: type icon, name strong + dir muted, +N −M, the coloured status letter; a click opens its diff. */
function ChangeName({ name }: { name: string }) {
  const ending = name.length > 24
    ? /\d+(?:\.[\p{L}\p{N}]{1,7})?$|[-_][\p{L}\p{N}]{1,14}(?:\.[\p{L}\p{N}]{1,7})?$|[A-Z][a-z]+(?:\.[\p{L}\p{N}]{1,7})?$|\.[\p{L}\p{N}]{1,7}$/u.exec(name)?.[0] ?? ''
    : ''
  return <span className="change-name"><span>{ending ? name.slice(0, -ending.length) : name}</span>{ending && <span>{ending}</span>}</span>
}

function LineCounts({ added, removed, partial }: { partial?: boolean; added?: number | null; removed?: number | null }) {
  if (!added && !removed && !partial) return null
  return <span className="diff-stat num" data-tip={partial ? 'Часть новых файлов не подсчитана. Показан минимум добавленных строк.' : undefined}>
    {(!!added || partial) && <span className="add">{partial ? added ? '≥+' + added : '…' : '+' + added}</span>}
    {!!added && !!removed && ' '}
    {!!removed && <span className="del">−{removed}</span>}
  </span>
}

function ChangeRow({ cwd, f, staged = false, stageOn = false, blocked = false, showDir = true, onStage, onDiscard }: {
  cwd: string; f: GitFile; staged?: boolean; stageOn?: boolean; blocked?: boolean; showDir?: boolean; onStage?: () => void; onDiscard?: () => void
}) {
  const { dir, name } = splitPath(f.path)
  const Icon = iconOf(f.path)
  const [menu, setMenu] = useState(false)
  const menuAnchor = useRef<HTMLButtonElement>(null)
  const openMenu = (anchor: HTMLButtonElement | null) => { menuAnchor.current = anchor; setMenu(true) }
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
      <div className="change-row" data-file-state={f.status}
        onClick={show} onContextMenu={(e) => { e.preventDefault(); openMenu(e.currentTarget.querySelector('button')) }}>
        <button type="button" className="change-open" aria-label={`Показать изменения: ${f.path}`} aria-description={STATUS_LABEL[f.status]} data-tip={`${f.path}: ${STATUS_LABEL[f.status]}`}
          onKeyDown={(e) => { if (isMenuKey(e)) { e.preventDefault(); openMenu(e.currentTarget) } }}>
          <Icon className="change-icon" aria-hidden />
          <ChangeName name={name} />
          {showDir && dir && <span className="change-dir" data-deep={dir.split('/').length > 2 || undefined}>
            {dir.includes('/') ? <><span>{dir.slice(0, dir.indexOf('/') + 1)}</span><bdi>{dir.slice(dir.indexOf('/') + 1)}</bdi></> : <bdi>{dir}</bdi>}
          </span>}
        </button>
        <span className="change-actions">
          <button type="button" className="icon-btn icon-btn-sm" aria-haspopup="menu" aria-expanded={menu} aria-label={`Действия с файлом ${f.path}`} data-tip="Действия с файлом"
            onClick={e => { e.stopPropagation(); openMenu(e.currentTarget) }}><Ellipsis /></button>
        </span>
        <LineCounts added={f.added} removed={f.removed} />
        <span className="gs" data-s={f.status} aria-label={STATUS_LABEL[f.status]}>{gsLetter(f.status)}</span>
      </div>
      <Menu anchor={menuAnchor} open={menu} onClose={() => setMenu(false)} items={items} label={`Файл ${name}`} placement="bottom-end" />
    </li>
  )
}
