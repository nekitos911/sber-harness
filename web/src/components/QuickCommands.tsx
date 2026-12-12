import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bot, MoreHorizontal, Pencil, Plus, SquareTerminal, Trash2 } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, setDraft, toast, useStore } from '../store'
import { send } from '../ws'
import type { Session } from '../types'
import { adoptSession, workspaceFor } from '../lib/actions'
import { commandIssue, quickProject, readQuickCommands, terminalInput, visibleCommands, type QuickCommand } from '../lib/quickCommands'
import { Button, Input, MenuButton, Segmented, Select, Switch, Textarea } from './ui'
import { Modal } from './ui/Dialog'
import type { MenuItem } from './ui/Menu'
import './QuickCommands.css'

const key = 'harness.quickCommands.v1'
const title = 'Быстрые команды'
const icon = (c: QuickCommand) => c.action === 'terminal' ? <SquareTerminal aria-hidden /> : <Bot aria-hidden />

function load() {
  try { return readQuickCommands(localStorage.getItem(key)) }
  catch { return null }
}

function currentProject(cwd: string) {
  const { workspaces, worktrees } = getState()
  return quickProject(cwd, workspaces.filter(w => w.kind !== 'root'), worktrees, workspaceFor(cwd))
}

async function launch(c: QuickCommand, cwd: string) {
  const project = currentProject(cwd)
  if (!cwd || (c.projectId && c.projectId !== project)) throw new Error('Выберите рабочую папку проекта')
  const { agents, defaultAgent, conn } = getState()
  const terminal = c.action === 'terminal'
  const agent = terminal ? 'shell' : (agents.find(a => a.enabled && a.id === defaultAgent) ?? agents.find(a => a.enabled))?.id
  if (!agent) throw new Error('Включите агента в настройках')
  if (terminal && conn !== 'open') throw new Error('Нет связи с терминалом')
  const input = terminal ? terminalInput(c) : null
  const session = await api<Session>('POST', '/sessions', {
    kind: terminal ? 'terminal' : 'chat', agent, cwd, workspaceId: project ?? undefined,
    title: c.label, ...(!terminal && c.immediate && { prompt: c.text }),
  })
  adoptSession(session)
  if (input !== null) {
    if (getState().conn !== 'open') throw new Error('Терминал открыт, связь прервалась. Команда не отправлена.')
    send({ t: 'term.in', id: session.id, data: input })
  } else if (!c.immediate) setDraft(session.id, c.text)
}

export function QuickCommands({ cwd }: { cwd: string }) {
  const workspaces = useStore(s => s.workspaces)
  const projects = workspaces.filter(w => w.kind !== 'root')
  const project = useStore(() => currentProject(cwd))
  const [commands, setCommands] = useState(load)
  const [draft, setDraftCommand] = useState<QuickCommand | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const running = useRef(false)
  const original = useRef<QuickCommand | undefined>(undefined)
  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key === key || e.key === null) setCommands(load())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])

  const visible = visibleCommands(commands ?? [], project)
  function edit(c?: QuickCommand) {
    original.current = c
    setError('')
    setDeleting(false)
    setDraftCommand(c ?? { id: '', label: '', text: '', action: 'terminal', immediate: false, projectId: null })
  }
  async function run(c: QuickCommand) {
    if (running.current) return
    const saved = load()
    if (JSON.stringify(saved?.find(item => item.id === c.id)) !== JSON.stringify(c)) {
      setCommands(saved)
      toast('Команда изменилась. Выберите её ещё раз.', 'error')
      return
    }
    running.current = true
    try { await launch(c, cwd) }
    catch (e) { toast(errorText(e), 'error') }
    finally { running.current = false }
  }
  const items: MenuItem[] = commands === null ? [
    { label: 'Не удалось прочитать локальные команды', disabled: true },
    { label: 'Повторить', onSelect: () => setCommands(load()) },
  ] : [
    ...visible.map(c => ({
      label: c.label + (c.projectId ? ' · ' + projects.find(p => p.id === c.projectId)?.name : '') + '\n' + c.text,
      icon: icon(c), disabled: !cwd,
      hint: (c.action === 'terminal' ? 'Терминал' : 'Агент') + ' · ' +
        (c.immediate ? c.action === 'terminal' ? 'Выполнить' : 'Отправить' : 'Вставить'),
      tip: (c.action === 'terminal' ? 'Терминал' : 'Агент') + ' · ' + cwd,
      onSelect: () => void run(c),
    })),
    { label: 'Добавить быструю команду', divider: !!visible.length, icon: <Plus />, onSelect: () => edit() },
  ]
  if (visible.length) items.push({ label: 'Изменить или удалить', icon: <Pencil />,
    children: visible.map(c => ({ label: c.label, icon: icon(c), hint: c.projectId ? 'Проект' : 'Для всех', onSelect: () => edit(c) })) })

  const close = () => setDraftCommand(null)
  const issue = draft && (commandIssue(draft) || (draft.projectId !== null && !projects.some(p => p.id === draft.projectId)
    ? 'Выберите проект.' : null))
  function save() {
    if (!draft || (!deleting && issue)) return
    const saved = load()
    if (!saved) return setError('Локальное хранилище недоступно.')
    if (draft.id && JSON.stringify(saved.find(c => c.id === draft.id)) !== JSON.stringify(original.current))
      return setError('Список изменился. Откройте команду заново.')
    const entry = { ...draft, label: draft.label.trim(), id: draft.id || crypto.randomUUID() }
    const next = deleting ? saved.filter(c => c.id !== draft.id)
      : draft.id ? saved.map(c => c.id === entry.id ? entry : c) : [...saved, entry]
    try { localStorage.setItem(key, JSON.stringify(next)) }
    catch { return setError('Не удалось сохранить команды. Проверьте доступ к локальному хранилищу.') }
    setCommands(next)
    close()
  }
  const patch = (change: Partial<QuickCommand>) => {
    setError('')
    if (draft) setDraftCommand({ ...draft, ...change })
  }
  const terminal = draft?.action === 'terminal'
  return <>
    <MenuButton label={title} icon={<MoreHorizontal />} placement="bottom-start" items={items} />
    {draft && createPortal(deleting ? <Modal key="delete" title="Удалить быструю команду?" danger submitLabel="Удалить"
      onSubmit={save} onClose={() => setDeleting(false)}>
      <strong className="quick-preview">{draft.label}</strong>
      <code className="quick-preview">{draft.text}</code>
      {error && <p role="alert" className="field-error">{error}</p>}
    </Modal> : <Modal key="edit" title={draft.id ? 'Изменить быструю команду' : 'Добавить быструю команду'}
      wide submitLabel="Сохранить" onSubmit={save} onClose={close} disabled={!!issue}
      extraAction={<>
        {draft.id && <Button variant="danger" icon={<Trash2 />} onClick={() => { setError(''); setDeleting(true) }}>Удалить</Button>}
        <kbd className="quick-shortcut">Ctrl+Enter</kbd>
      </>}>
      <div className="quick-fields" onKeyDown={e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
          e.preventDefault()
          e.stopPropagation()
          save()
        }
      }}>
        <div className="quick-name"><label className="field"><span>Метка</span>
          <Input placeholder={terminal ? 'Запустить тесты' : 'Проверить изменения'} value={draft.label} onChange={e => patch({ label: e.target.value })} />
        </label>
        <div className="field"><span>Действие</span>
          <Segmented<QuickCommand['action']> label="Действие" value={draft.action} onChange={action => patch({ action })}
            options={[{ value: 'terminal', label: 'Терминал' }, { value: 'agent', label: 'Агент' }]} />
        </div>
        </div>
        <label className="field quick-editor"><span>{terminal ? 'Команда' : 'Запрос'}</span>
          <Textarea rows={6} placeholder={terminal ? 'npm test' : 'Что поручить агенту?'} mono={terminal} spellCheck={!terminal} value={draft.text} onChange={e => patch({ text: e.target.value })} />
        </label>
        <div className="quick-toggle">
          <div>Выполнить сразу
            <div className="field-hint">{draft.immediate ? terminal ? 'Команда запустится в новом терминале.' : 'Запрос отправится в новый чат.'
              : terminal ? 'Одна строка в терминале. Для запуска нажмите Enter.' : 'Запрос останется в черновике нового чата.'}</div>
          </div>
          <Switch label="Выполнить сразу" checked={draft.immediate} onChange={immediate => patch({ immediate })} />
        </div>
        <div className="quick-scope">
          <div className="field"><span>Где показывать</span>
            <Segmented<'all' | 'project'> label="Область" value={draft.projectId === null ? 'all' : 'project'}
              options={[{ value: 'all', label: 'Для всех проектов' }, { value: 'project', label: 'Проект' }]}
              onChange={v => patch({ projectId: v === 'all' ? null : project ?? projects[0]?.id ?? '' })} />
          </div>
          <div className="field">{draft.projectId !== null && <><span>Проект</span><Select label="Проект" value={draft.projectId} placeholder="Выберите проект"
              options={projects.map(p => ({ value: p.id, label: p.name, hint: p.path }))} onChange={projectId => patch({ projectId })} /></>}
          </div>
        </div>
        {(error || (draft.label.trim() && draft.text.trim() && issue)) && <div role="alert" className="field-error">{error || issue}</div>}
        <div className="field-hint">Сохраняется на этом устройстве. Не вставляйте пароли и токены.</div>
      </div>
    </Modal>, document.body)}
  </>
}
