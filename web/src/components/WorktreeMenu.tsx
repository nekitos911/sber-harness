import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowUp, ChevronRight, EyeOff, Folder, FolderGit2, GitCompareArrows, Search, ClipboardCopy, Ellipsis, FolderMinus, FolderOpen, GitBranchPlus, Info, ListChecks, Mail, MessageSquarePlus, Code, Moon, Pin, PinOff, RefreshCw, SquareTerminal, Sun, Trash2 } from 'lucide-react'
import { api, ApiError, errorText } from '../api'
import { closeDialog, dirtyKey, getState, hasFeature, openDialog, openSession, openTask, wtKey, openWorktree, openWorktreeOverview, showPanel, setState, toast, useStore } from '../store'
import { basename, COLUMNS, normPath } from '../lib/format'
import { archiveMany } from '../lib/sessionActions'
import { cliLive } from '../lib/sessionState'
import { duplicateChatLabels, projectLabels } from '../lib/workContext'
import { useSbPrefs } from './WorkspaceParams'
import { isMac } from '../lib/keys'
import { moveTask, newChat, newTerminal, sessionActionKey } from '../lib/actions'
import { runAction, useActionJob } from '../lib/jobs'
import { loadWorktrees } from '../ws'
import type { Task, Workspace, Worktree } from '../types'
import { Button, Checkbox, Dialog, Input, Segmented, Textarea, type MenuItem } from './ui'

type BranchMode = 'no' | 'safe' | 'force'
const BRANCH_OPTIONS = [
  { value: 'no' as const, label: 'Не удалять ветку' },
  { value: 'safe' as const, label: 'Удалить, если слита', hint: 'git branch -d' },
  { value: 'force' as const, label: 'Удалить принудительно', hint: 'git branch -D' },
]

// ---------- UI-local unread marks (localStorage) ----------

const UNREAD_KEY = 'harness.wt.unread'
function readUnread(): string[] {
  try { return JSON.parse(localStorage.getItem(UNREAD_KEY) ?? '[]') as string[] } catch { return [] }
}
export function setUnread(path: string, on: boolean) {
  const next = new Set(readUnread())
  if (on) next.add(normPath(path)); else next.delete(normPath(path))
  try { localStorage.setItem(UNREAD_KEY, JSON.stringify([...next])) } catch { /* storage blocked: mark lives until reload */ }
  window.dispatchEvent(new Event('harness:unread'))
}
export const isUnread = (path: string) => readUnread().includes(normPath(path))

// ---------- actions ----------

export function openFolder(cwd: string, onError?: (message: string) => void) {
  return openLocation('explorer', cwd, undefined, onError)
}

export const REVEAL = isMac ? 'Показать в Finder' : /win/i.test(navigator.platform) ? 'Показать в проводнике' : 'Показать в файловом менеджере'

/** A program or script opens its containing folder. The API decides what the desktop can launch. */
export function openFile(path: string, how: 'file' | 'reveal' = 'file', cwd?: string, onError?: (message: string) => void) {
  return openLocation(how, cwd, path, onError)
}

function openLocation(target: string, cwd?: string, path?: string, onError?: (message: string) => void) {
  return runAction(`open:${target}:${cwd ?? ''}:${path ?? ''}`, path ? 'Открываем файл' : 'Открываем папку', async () => {
    await api('POST', '/open', { target, cwd, path }, { timeoutMs: 30000 })
    toast(path ? `Открытие запрошено: ${basename(path)}` : `Открытие запрошено: ${basename(cwd ?? '')}`, 'ok')
  }, { onError })
}

const treeMetaKey = (path: string) => `tree-meta:${normPath(path)}`
function patchMeta(workspaceId: string, path: string, meta: Partial<NonNullable<Worktree['meta']>>, onError?: (error: string) => void) {
  return runAction(treeMetaKey(path), 'Сохраняем сведения о рабочем дереве', async () => {
    const saved = await api<Worktree['meta']>('PATCH', '/worktrees/meta', { path, ...meta })
    if (saved) setState((s) => ({ worktrees: { ...s.worktrees, [workspaceId]: (s.worktrees[workspaceId] ?? []).map((w) => w.path === path ? { ...w, meta: saved } : w) } }))
    return true
  }, { inline: !!onError, onError })
}

export const copy = (text: string, what: string) => runAction(`clipboard:${text}`, 'Копируем', async () => {
  try { await navigator.clipboard.writeText(text) } catch { throw new Error('Буфер обмена недоступен') }
  toast(`Скопировано: ${what}`, 'ok')
}, { inline: true })

/** Worktree context menu: the frequent actions first, the rare ones under «Ещё», delete last. */
export function worktreeMenu(ws: Workspace, wt: Worktree, task: Task | undefined, ide: boolean): MenuItem[] {
  if (wt.available === false) return [
    { label: 'Обновить рабочие деревья', icon: <RefreshCw />, onSelect: () => void loadWorktrees(ws.id, true) },
    { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => copy(wt.path, 'путь') },
  ]
  const meta = wt.meta ?? {}
  const name = wt.branch ?? basename(wt.path)
  const canOpen = hasFeature('open')
  const canMeta = hasFeature('worktree-meta')
  const where = { cwd: wt.path, workspaceId: ws.id }
  const { sessions } = getState()
  const duplicates = duplicateChatLabels(sessions)
  const chats = sessions.filter((s) => s.kind === 'chat' && wtKey(s.worktreePath || s.cwd) === wtKey(wt.path))
  const finished = chats.filter((s) => s.status === 'done' && !s.archived && !cliLive(s))
  const external = chats.some(cliLive)
  const more: MenuItem[] = [
    ...(finished.length ? [{ label: `Архивировать завершённые чаты (${finished.length})`, onSelect: () => void archiveMany(finished) }] : []),
    ...(canMeta ? [
      meta.sleeping
        ? { label: 'Разбудить', icon: <Sun />, actionKey: treeMetaKey(wt.path), onSelect: () => void patchMeta(ws.id, wt.path, { sleeping: false }) }
        : { label: 'Перевести в сон', icon: <Moon />, actionKey: treeMetaKey(wt.path), onSelect: () => void patchMeta(ws.id, wt.path, { sleeping: true }) },
      meta.pinned
        ? { label: 'Открепить', icon: <PinOff />, actionKey: treeMetaKey(wt.path), onSelect: () => void patchMeta(ws.id, wt.path, { pinned: false }) }
        : { label: 'Закрепить', icon: <Pin />, actionKey: treeMetaKey(wt.path), onSelect: () => void patchMeta(ws.id, wt.path, { pinned: true }) },
      { label: 'Изменить сведения…', icon: <Info />, onSelect: () => openDialog({ kind: 'wt-info', workspaceId: ws.id, path: wt.path }) },
    ] : []),
    ...(task ? COLUMNS.map((c) => ({ label: `Статус задачи: ${c.label}${c.id === task.status ? ' ✓' : ''}`, icon: <ListChecks />, actionKey: `move-task:${task.id}`, onSelect: () => void moveTask(task, c.id) })) : []),
    ...(ide && canOpen ? [{ label: 'Открыть в IDE', icon: <Code />, onSelect: () => void openLocation('ide', wt.path) }] : []),
    ...(wt.branch ? [{ label: 'Копировать ветку', icon: <ClipboardCopy />, onSelect: () => copy(wt.branch!, 'ветка') }] : []),
    ...(!wt.branch && wt.head && !/^0+$/.test(wt.head) ? [{ label: 'Копировать хеш коммита', icon: <ClipboardCopy />, onSelect: () => copy(wt.head, 'хеш коммита') }] : []),
    { label: 'Копировать имя', icon: <ClipboardCopy />, onSelect: () => copy(meta.label || name, 'имя') },
    { label: 'Отметить непрочитанным', icon: <Mail />, onSelect: () => setUnread(wt.path, true) },
  ]
  return [
    { label: 'Открыть обзор рабочего дерева', icon: <Info />, onSelect: () => { setUnread(wt.path, false); openWorktreeOverview(wt.path) } },
    ...(canOpen ? [{ label: 'Открыть папку', icon: <FolderOpen />, onSelect: () => openFolder(wt.path) }] : []),
    { label: 'Новый чат', icon: <MessageSquarePlus />, actionKey: sessionActionKey('chat', where), onSelect: () => void newChat(where) },
    ...(chats.length ? [{ label: 'Связанные чаты', children: chats.map((s) => ({
      label: duplicates.get(s.id) || s.title || s.id, hint: s.archived ? 'Архив' : undefined, onSelect: () => openSession(s.id),
    })) }] : []),
    ...(task ? [{ label: 'Открыть задачу', onSelect: () => openTask(task.id) }] : []),
    ...(task?.pr?.url && task.workspaceId === ws.id && task.branch && task.branch === wt.branch && /^https?:\/\//i.test(task.pr.url) ? [{ label: 'Открыть PR', onSelect: () => { window.open(task.pr!.url, '_blank', 'noopener,noreferrer') } }] : []),
    { label: 'Открыть изменения', onSelect: () => { openWorktreeOverview(wt.path); showPanel('changes') } },
    { label: 'Показать файлы дерева', icon: <FolderOpen />, onSelect: () => { openWorktree(wt.path); showPanel('files') } },
    { label: 'Терминал', icon: <SquareTerminal />, actionKey: sessionActionKey('terminal', where), onSelect: () => void newTerminal(where) },
    { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => copy(wt.path, 'путь') },
    { label: 'Ещё', icon: <Ellipsis />, children: more },
    ...(!wt.main ? [{ label: 'Удалить рабочее дерево', hint: external ? 'Потребуется подтвердить закрытие внешнего CLI' : undefined, icon: <Trash2 />, danger: true, divider: true, onSelect: () => openDialog({ kind: 'wt-delete', workspaceId: ws.id, path: wt.path }) }] : []),
  ]
}

/** Project row menu. */
export function projectMenu(ws: Workspace, name = ws.name): MenuItem[] {
  return [
    { label: !ws.isGit || ws.kind === 'root' || ws.kind === 'folder' ? 'Открыть обзор папки' : 'Открыть обзор проекта',
      icon: <Info />, onSelect: () => openWorktreeOverview(ws.path) },
    { label: 'Новый чат', icon: <MessageSquarePlus />, actionKey: sessionActionKey('chat', { cwd: ws.path }), onSelect: () => void newChat({ cwd: ws.path, workspaceId: ws.id }) },
    ...(ws.isGit ? [{ label: 'Новое рабочее дерево…', icon: <GitBranchPlus />, onSelect: () => openDialog({ kind: 'worktree', workspaceId: ws.id }) }] : []),
    ...(ws.isGit ? [{ label: 'Обновить рабочие деревья', icon: <RefreshCw />, onSelect: () => void loadWorktrees(ws.id, true) }] : []),
    ...(hasFeature('open') ? [{ label: 'Открыть папку', icon: <FolderOpen />, onSelect: () => openFolder(ws.path) }] : []),
    ...(ws.isGit ? [{ label: 'Очистить рабочие деревья…', icon: <Trash2 />, onSelect: () => openDialog({ kind: 'wt-cleanup', workspaceId: ws.id }) }] : []),
    { label: 'Ещё', icon: <Ellipsis />, children: [
      { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => copy(ws.path, 'путь') },
    ] },
    ...(ws.kind !== 'root' ? [{ label: 'Убрать проект из списка…', icon: <FolderMinus />, danger: true, divider: true, onSelect: () => removeProject(ws, name) }] : []),
  ]
}

/** Only the registration goes: the folder, its worktrees and chats stay on disk; «Добавить проект» brings it back. */
function removeProject(ws: Workspace, name: string) {
  openDialog({
    kind: 'confirm', danger: true, ok: 'Убрать проект', title: `Убрать проект «${name}» из списка?`,
    text: `Папка ${ws.path} и её рабочие деревья на диске не изменятся. Вернуть проект можно через «Добавить проект».`,
    wait: true, onConfirm: async () => {
      await api('DELETE', `/workspaces/${encodeURIComponent(ws.id)}`)
      setState((s) => ({ workspaces: s.workspaces.filter((w) => w.id !== ws.id) }))
      toast(`Проект «${name}» убран из списка`, 'ok')
      return true
    },
  })
}

// ---------- dialogs ----------

function useWorktree(workspaceId: string, path: string) {
  return useStore((s) => s.worktrees[workspaceId]?.find((w) => normPath(w.path) === normPath(path)))
}

interface CliHistory { count: number; version: string }
interface Refusal { dirty?: number; ahead?: number; running?: number; cliHistory?: CliHistory }

/** What is at stake in a worktree, from the enriched list or a 409 answer. */
function Stakes({ wt, refusal }: { wt: Worktree | undefined; refusal: Refusal | null }) {
  const dirty = refusal?.dirty ?? wt?.dirty ?? 0
  const ahead = refusal?.ahead ?? wt?.ahead ?? 0
  const running = refusal?.running ?? wt?.running ?? 0
  const sessions = wt?.sessions ?? 0
  const lines = [
    dirty > 0 && `${dirty} незакоммиченных файлов будут потеряны`,
    ahead > 0 && `${ahead} коммитов ещё не в базовой ветке`,
    running > 0 && `${running} агентов ещё работают. Дождитесь завершения или остановите их`,
    sessions > 0 && `${sessions} сессий уйдут в архив (история сохранится)`,
  ].filter(Boolean) as string[]
  if (!lines.length) return <p className="muted">Перед удалением проверим файлы, слияние ветки и активные процессы.</p>
  return <ul className="stakes">{lines.map((l) => <li key={l}>{l}</li>)}</ul>
}

export function DeleteWorktreeDialog({ workspaceId, path }: { workspaceId: string; path: string }) {
  const wt = useWorktree(workspaceId, path)
  const [branch, setBranch] = useState<BranchMode>('no')
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [history, setHistory] = useState<CliHistory | null>(null)
  const [closedCli, setClosedCli] = useState(false)
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const risky = !!(refusal || (wt && ((wt.dirty ?? 0) > 0 || (wt.ahead ?? 0) > 0 || (wt.running ?? 0) > 0)))

  const submit = async () => {
    const state = getState()
    if (Object.entries(state.dirty).some(([key, dirty]) => dirty && key.startsWith(dirtyKey(path, '')))) {
      setError('Сохраните открытые изменения редактора перед удалением дерева.')
      return
    }
    if (history && !closedCli) return
    setBusy(true)
    setError(null)
    try {
      const r = await api<{ branchDeleted?: boolean; archivedSessions?: number }>('DELETE', `/workspaces/${encodeURIComponent(workspaceId)}/worktrees`, {
        path, deleteBranch: wt?.branch ? branch : 'no', force: refusal ? sure : undefined,
        closedCliVersion: closedCli ? history?.version : undefined,
      })
      toast(`Рабочее дерево удалено${r?.branchDeleted ? ', ветка тоже' : ''}`, 'ok')
      void loadWorktrees(workspaceId)
      closeDialog()
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const data = e.data && typeof e.data === 'object' ? (e.data as Refusal) : null
        if (data?.cliHistory?.version && data.cliHistory.count > 0) {
          setClosedCli(false)
          setHistory(data.cliHistory)
          setRefusal(null)
          setSure(false)
          if (history) setError('История CLI изменилась. Проверьте её ещё раз.')
          return
        }
        const canOverride = data && typeof data.dirty === 'number' && data.running === 0
        setSure(false)
        setRefusal(canOverride ? data : null)
        setError(canOverride ? errorText(e) + '. Безопаснее оставить дерево или скрыть его.' : errorText(e))
      } else setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog title={`Удалить рабочее дерево ${wt?.branch ?? basename(path)}?`} submitLabel={busy ? 'Удаляем…' : 'Удалить рабочее дерево'} danger
      busy={busy} disabled={!!refusal && !sure || !!history && !closedCli} onClose={closeDialog} onSubmit={() => void submit()}>
      <p className="mono muted wt-path">{path}</p>
      <Stakes wt={wt} refusal={refusal} />
      {history && <>
        <p>В дереве есть история внешнего CLI. Сеансов — {history.count}. Harness не видит, закрыты ли их терминалы. Перед удалением завершите работу в них.</p>
        <Checkbox checked={closedCli} onChange={setClosedCli}>Все внешние сеансы CLI в этом дереве закрыты</Checkbox>
      </>}
      {wt?.branch && <div className="field">
        <span>Ветка <span className="mono">{wt.branch}</span></span>
        <Segmented label="Что сделать с веткой" value={branch} onChange={setBranch} options={BRANCH_OPTIONS} />
      </div>}
      {refusal && <Checkbox checked={sure} onChange={setSure}>Я понимаю, изменения будут потеряны</Checkbox>}
      {risky && !refusal && <p className="field-hint">Если сервер найдёт несохранённую работу, он попросит подтверждение.</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </Dialog>
  )
}

export function WorktreeInfoDialog({ workspaceId, path }: { workspaceId: string; path: string }) {
  const wt = useWorktree(workspaceId, path)
  const [label, setLabel] = useState(wt?.meta?.label ?? '')
  const [note, setNote] = useState(wt?.meta?.note ?? '')
  const [error, setError] = useState<string | null>(null)
  const busy = !!useActionJob(treeMetaKey(path))
  return (
    <Dialog title="Сведения о рабочем дереве" submitLabel="Сохранить" busy={busy} progress="Сохраняем…" lockWhileBusy onClose={closeDialog}
      onSubmit={async () => {
        setError(null)
        if (await patchMeta(workspaceId, path, { label: label.trim(), note: note.trim() }, setError)) {
          closeDialog()
          toast('Сведения о рабочем дереве сохранены', 'ok')
        }
      }}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <p className="mono muted wt-path">{path}</p>
      <label className="field"><span>Название</span><Input autoFocus value={label} placeholder={wt?.branch ?? basename(path)} onChange={(e) => setLabel(e.target.value)} /></label>
      <label className="field"><span>Заметка</span><Textarea rows={3} value={note} placeholder="Зачем это дерево, что в нём проверяется" onChange={(e) => setNote(e.target.value)} /></label>
    </Dialog>
  )
}

type CleanupOperation = 'remove' | 'sleep'
type CleanupRow = {
  workspaceId: string; project?: string; path: string; branch?: string | null; label?: string | null
  reasons: string[]; outcome?: 'removed' | 'hidden' | 'skipped' | 'failed'
}
type CleanupInventoryRow = CleanupRow & Pick<Worktree, 'generatedLabel' | 'dirty' | 'ahead' | 'running'>
type CleanupPreview = { id: string; operation: CleanupOperation; rows: CleanupRow[] }

const cleanupOutcome = { removed: 'Удалено', hidden: 'Скрыто', skipped: 'Пропущено', failed: 'Ошибка' }
const cleanupKey = (row: CleanupRow) => normPath(row.path)

function cleanupInventoryRow(ws: Workspace, wt: Worktree, cached?: Worktree): CleanupInventoryRow {
  // The cheap inventory has session counts. Reuse Git facts already loaded for the same checkout.
  const sameCheckout = wt.available !== false && cached?.available !== false && wt.head &&
    cached?.head === wt.head && cached.branch === wt.branch
  return {
    workspaceId: ws.id, project: ws.name, path: wt.path, branch: wt.branch, label: wt.meta?.label,
    generatedLabel: wt.generatedLabel, reasons: [], running: wt.running,
    dirty: wt.dirty ?? (sameCheckout ? cached.dirty : undefined),
    ahead: wt.ahead ?? (sameCheckout ? cached.ahead : undefined),
  }
}

const CleanupIdentity = memo(function CleanupIdentity({ row, source, preview, selected, disabled, onChange }: {
  row: CleanupRow; source?: CleanupInventoryRow; preview: boolean
  selected: boolean; disabled: boolean; onChange: (row: CleanupRow, selected: boolean) => void
}) {
  const label = row.label !== source?.generatedLabel ? row.label : null
  const name = row.branch || label || 'Отдельная рабочая копия'
  const folder = basename(row.path)
  const { running = 0, dirty = 0, ahead = 0 } = source ?? {}
  const heading = <><strong dir="auto">{name}</strong>{row.branch && label && label !== name && <span className="muted"> · {label}</span>}</>
  const counts = [
    running > 0 && 'В работе',
    dirty > 0 && `Изменено файлов: ${dirty}`,
    ahead > 0 && `Коммитов вне базы: ${ahead}`,
  ].filter(Boolean).join(' · ')
  return <div className="cleanup-identity">
    {preview ? <div className="cleanup-name">{heading}</div> :
      <Checkbox checked={selected} disabled={disabled} onChange={(on) => onChange(row, on)}>
        {heading}<span className="sr-only"> · папка {folder}</span>
      </Checkbox>}
    {!preview && counts && <span className="cleanup-facts num" data-tip={counts} aria-label={counts}>
      {running > 0 && <span className="cleanup-running"><span aria-hidden />В работе</span>}
      {dirty > 0 && <span aria-label={`Изменено файлов: ${dirty}`}><GitCompareArrows aria-hidden />{dirty}</span>}
      {ahead > 0 && <span aria-label={`Коммитов вне базы: ${ahead}`}><ArrowUp aria-hidden />{ahead}</span>}
    </span>}
    <details className="cleanup-location">
      <summary aria-label={`Путь к папке ${folder}, ${name}`} data-tip={row.path}>
        <Folder aria-hidden /><span dir="ltr">{folder}</span><ChevronRight aria-hidden />
      </summary>
      <div className="cleanup-location-details">
        <strong dir="auto">{name}</strong>
        {label && label !== name && <span>{label}</span>}
        {row.label && row.label === source?.generatedLabel && <span>{row.label}</span>}
        <span className="mono" dir="ltr">{row.path}</span>
      </div>
    </details>
  </div>
})

export function CleanupDialog({ workspaceId }: { workspaceId?: string }) {
  const all = useStore((s) => s.workspaces)
  const { projectNames } = useSbPrefs()
  const names = useMemo(() => projectLabels(all, projectNames), [all, projectNames])
  const projects = useMemo(() => all.filter((w) => w.isGit && (!workspaceId || w.id === workspaceId)), [all, workspaceId])
  const [inventory, setInventory] = useState<CleanupInventoryRow[] | null>(null)
  const [missing, setMissing] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState(new Set<string>())
  const [preview, setPreview] = useState<CleanupPreview | null>(null)
  const [results, setResults] = useState<CleanupRow[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const stage = useRef<HTMLHeadingElement>(null)
  const titles = useRef(projects)
  const inventoryByPath = useRef(new Map<string, CleanupInventoryRow>())
  useEffect(() => {
    let current = true
    const sources = titles.current
    const controller = new AbortController()
    const results: Worktree[][] = []
    const failed = new Set<number>()
    let next = 0
    const load = async () => {
      while (current && next < sources.length) {
        const i = next++
        try {
          results[i] = await api<Worktree[]>('GET', '/workspaces/' + encodeURIComponent(sources[i].id) + '/worktrees', undefined, { signal: controller.signal })
        } catch { failed.add(i) }
      }
    }
    void Promise.all(Array.from({ length: Math.min(3, sources.length) }, load)).then(() => {
      if (!current) return
      setMissing(sources.filter((_, i) => failed.has(i)).map((p) => p.name))
      const { worktrees } = getState()
      const loaded = results.flatMap((trees, i) => {
        const ws = sources[i]
        const cache = new Map((worktrees[ws.id] ?? []).map(w => [wtKey(w.path), w]))
        return trees.filter(w => !w.main && !w.orphan).map(w => cleanupInventoryRow(ws, w, cache.get(wtKey(w.path))))
      })
      inventoryByPath.current = new Map(loaded.map(row => [cleanupKey(row), row]))
      setInventory(loaded)
    })
    return () => { current = false; controller.abort() }
  }, [])

  const needle = query.trim().toLowerCase()
  const visible = useMemo(() => {
    if (!needle) return inventory ?? []
    return (inventory ?? []).filter(row => [names.get(row.workspaceId), row.project, row.label, row.branch, row.path].some(v => v?.toLowerCase().includes(needle)))
  }, [inventory, needle, names])
  const rows = results ?? preview?.rows ?? visible
  const chosen = useMemo(() => (inventory ?? []).filter(row => selection.has(cleanupKey(row))), [inventory, selection])
  const runnable = preview?.rows.filter((row) => !row.reasons.length).length ?? 0
  const pending = results?.filter((row) => row.outcome === 'skipped' || row.outcome === 'failed') ?? []
  useEffect(() => { if (preview || results) stage.current?.focus() }, [preview, results])

  const mark = useCallback((row: CleanupRow, checked: boolean) => {
    setSelection(previous => {
      const next = new Set(previous)
      if (checked && next.size < 150) next.add(cleanupKey(row))
      else if (!checked) next.delete(cleanupKey(row))
      return next
    })
  }, [])
  const checkRows = async (operation: CleanupOperation, selectionRows = chosen) => {
    setBusy('Проверяем деревья…')
    setError('')
    try {
      const result = await api<CleanupPreview>('POST', '/worktrees/cleanup/preview', { operation, rows: selectionRows.map(({ workspaceId, path }) => ({ workspaceId, path })) })
      setPreview(result)
      setResults(null)
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(null) }
  }
  const run = async () => {
    if (!preview) return
    setBusy(preview.operation === 'remove' ? 'Удаляем деревья…' : 'Скрываем деревья…')
    setError('')
    try {
      const result = await api<{ rows: CleanupRow[] }>('POST', '/worktrees/cleanup/apply', { id: preview.id })
      setResults(result.rows)
      const removed = new Set(result.rows.filter((row) => row.outcome === 'removed').map(cleanupKey))
      if (removed.size) {
        setInventory((rows) => rows?.filter((row) => !removed.has(cleanupKey(row))) ?? null)
        setSelection((selected) => new Set([...selected].filter((key) => !removed.has(key))))
      }
      for (const id of new Set(result.rows.map((r) => r.workspaceId))) void loadWorktrees(id)
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(null) }
  }
  const back = () => { setPreview(null); setResults(null); setError('') }
  const groups = useMemo(() => {
    const grouped = new Map<string, CleanupRow[]>()
    for (const row of rows) {
      const group = grouped.get(row.workspaceId)
      if (group) group.push(row)
      else grouped.set(row.workspaceId, [row])
    }
    return grouped
  }, [rows])
  const selectedVisible = visible.filter(row => selection.has(cleanupKey(row))).length
  const hiddenSelection = selection.size - selectedVisible
  const allVisible = !!visible.length && selectedVisible === visible.length
  const submitLabel = results ? (pending.length ? 'Проверить оставшиеся' : 'Готово') : preview
    ? `${preview.operation === 'remove' ? 'Удалить' : 'Скрыть'} (${runnable})`
    : <span>Проверить<span className="cleanup-wide"> перед удалением</span></span>
  const project = workspaceId ? names.get(workspaceId) : null
  return (
    <Dialog title="Рабочие деревья"
      submitLabel={submitLabel} cancelLabel={null} wide busy={!!busy} lockWhileBusy progress={busy}
      danger={!results && preview?.operation === 'remove'} disabled={!results && (preview ? !runnable : !chosen.length)}
      onClose={closeDialog} onSubmit={() => results ? pending.length ? void checkRows(preview!.operation, pending) : closeDialog() : preview ? void run() : void checkRows('remove')}
      extraAction={results || preview ? <Button disabled={!!busy} onClick={back} icon={<ArrowLeft />}>К выбору</Button>
        : <Button disabled={!!busy || !chosen.length} onClick={() => void checkRows('sleep')} icon={<EyeOff />}
            tip="Скрыть выбранные деревья в боковой панели. Файлы останутся на диске.">Скрыть</Button>}>
      <div className="cleanup-body">
        <div className="cleanup-scope">
          <FolderGit2 aria-hidden />
          <span className="ellipsis" data-tip={project || undefined}>{project || 'Все проекты'}</span>
          {inventory && <span className="num">· {inventory.length}</span>}
        </div>
        {!preview && !results && <div className="cleanup-tools">
          <label className="cleanup-search">
            <Search aria-hidden />
            <Input type="search" aria-label="Найти дерево" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder={project ? 'Найти ветку или папку' : 'Проект, ветка или путь'} data-initial-focus />
          </label>
          <div className="cleanup-toolbar">
            <Checkbox disabled={!!busy || !visible.length || selection.size === 150 && !selectedVisible}
              checked={allVisible} indeterminate={selectedVisible > 0 && !allVisible}
              onChange={() => {
                const next = new Set(selection)
                for (const row of visible) {
                  if (allVisible || selection.size === 150) next.delete(cleanupKey(row))
                  else if (next.size < 150) next.add(cleanupKey(row))
                }
                setSelection(next)
              }}>{needle ? 'Найденные' : 'Все'}</Checkbox>
            <span className="muted num" role="status">Выбрано {selection.size}{selection.size === 150 ? ' из 150' : ''}</span>
            {selection.size > 0 && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setSelection(new Set())}>Сбросить</Button>}
          </div>
          {hiddenSelection > 0 && <p role="status">Вне фильтра выбрано {hiddenSelection}.{' '}
            <button type="button" className="link-btn" onClick={() => setQuery('')}>Показать все</button></p>}
        </div>}
        {preview && <div className="cleanup-stage">
          <h3 ref={stage} tabIndex={-1}>{results ? 'Результаты операции' : preview.operation === 'remove' ? 'Проверка перед удалением' : 'Проверка перед скрытием'}</h3>
          {!results && <p>{runnable ? `Можно ${preview.operation === 'remove' ? 'удалить' : 'скрыть'} ${runnable} из ${preview.rows.length}.`
            : preview.operation === 'remove' ? 'Выбранные деревья нельзя удалить.' : 'Выбранные деревья нельзя скрыть.'}</p>}
          {preview.operation === 'remove' && (results ?? preview.rows).some((r) => r.reasons.length > 0) && (
            <Button size="sm" disabled={!!busy} onClick={() => void checkRows('sleep', (results ?? preview.rows).filter((r) => r.reasons.length > 0))}>Проверить скрытие остальных</Button>
          )}
          {preview.operation === 'sleep' && !results && <p>Папки и файлы останутся на диске. Показать деревья снова можно в боковой панели.</p>}
        </div>}
        <div className="cleanup-scroll" role="region" aria-label="Список рабочих деревьев">
          {missing.length > 0 && <p role="status">Не удалось загрузить: {missing.join(', ')}</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
          {!inventory && <p role="status">Загружаем проекты…</p>}
          {!!inventory && !rows.length && <p>{query ? 'По этому запросу деревьев нет.' : 'Дополнительных рабочих деревьев нет.'}</p>}
          {[...groups].map(([id, group]) => {
            const list = <ul className="cleanup-list" key={id}>
              {group.map((row) => {
                const key = cleanupKey(row)
                const selected = selection.has(key)
                return <li className="cleanup-entry" key={key} data-selected={!preview && selected || undefined}>
                  <CleanupIdentity row={row} source={inventoryByPath.current.get(key)} preview={!!preview} selected={selected}
                    disabled={!!busy || (!selected && selection.size >= 150)} onChange={mark} />
                  {preview && <div className="cleanup-verdict" data-outcome={row.outcome}>
                    <strong>{row.outcome ? cleanupOutcome[row.outcome] : row.reasons.length ? 'Недоступно' : preview.operation === 'sleep' ? 'Можно скрыть' : 'Можно удалить'}</strong>
                    {row.reasons.length > 0 && <ul>{row.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
                  </div>}
                </li>
              })}
            </ul>
            if (workspaceId) return list
            const selectedCount = group.filter(row => selection.has(cleanupKey(row))).length
            return <details key={id} className="cleanup-project" open={!!preview || !!query || groups.size <= 5}>
              <summary>{names.get(id) || group[0].project || id} <span className="muted num">{group.length}</span>
                {!preview && selectedCount > 0 && <span className="muted"> · выбрано {selectedCount}</span>}
              </summary>
              {list}
            </details>
          })}
        </div>
        {!preview && !results && <p className="cleanup-safety">
          <Info aria-hidden /><span>Перед удалением проверим файлы и процессы. Ветки и чаты останутся.</span>
        </p>}
      </div>
    </Dialog>
  )
}

export const ideEnabled = () => !!(getState().settings as unknown as { ide?: unknown } | null)?.ide
