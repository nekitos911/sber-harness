import { useRef, useState } from 'react'
import { Eye, EyeOff, FilePlus2, GitBranch, GripVertical, Settings2, SquareTerminal, Terminal, TerminalSquare } from 'lucide-react'
import { useStore } from '../store'
import { newTerminal, type Where } from '../lib/actions'
import { loadDraft, saveDraft } from '../lib/draft'
import { IconButton, Popover } from './ui'

import { useTerminalIcons } from './ToolIcons'
const key = 'quick-tab-tools'
type Layout = { order: string[]; hidden: string[] }

export function QuickTabTools({ where, busy, close, markdown }: { markdown: () => void; where: Where; busy: boolean; close: () => void }) {
  const shells = useStore(st => st.shellProfiles)
  const icons = useTerminalIcons()
  const [layout, setLayout] = useState<Layout>(() => {
    const saved = loadDraft<Layout>(key)
    return Array.isArray(saved?.order) && Array.isArray(saved?.hidden) ? saved : { order: [], hidden: [] }
  })
  const [editing, setEditing] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const dragging = useRef<string | null>(null)
  const tools = [
    ...(shells.length ? shells.map(p => ({
      id: p.id, label: 'Терминал · ' + p.label, icon: p.id === 'git-bash' ? GitBranch : p.id === 'cmd' ? Terminal : SquareTerminal,
      run: () => void newTerminal(where, p.id), disabled: busy,
    })) : [{ id: 'terminal', label: 'Новый терминал', icon: TerminalSquare, run: () => void newTerminal(where), disabled: busy }]),
    { id: 'markdown', label: 'Новый Markdown', icon: FilePlus2, run: markdown, disabled: !where.cwd },
  ]
  const rank = (id: string) => layout.order.includes(id) ? layout.order.indexOf(id) : layout.order.length
  tools.sort((a, b) => rank(a.id) - rank(b.id))
  const save = (next: Layout) => { setLayout(next); saveDraft(key, next) }
  const move = (id: string, index: number) => {
    const order = tools.map(t => t.id).filter(k => k !== id)
    if (!tools.some(t => t.id === id) || index < 0 || index > order.length) return
    order.splice(index, 0, id)
    save({ ...layout, order })
  }
  return <div className="quick-tab-tools">
    {tools.filter(t => !layout.hidden.includes(t.id)).map(({ id, label, icon: Icon, run, disabled }) =>
      <IconButton key={id} label={label} icon={icons[id] ? <img width={16} height={16} alt="" src={icons[id]} /> : <Icon aria-hidden />} disabled={disabled}
        onClick={() => { close(); run() }} />)}
    <IconButton label="Настроить меню вкладок" ref={anchor} aria-expanded={editing} icon={<Settings2 />}
      onClick={() => setEditing(!editing)} />
    {editing && <Popover anchor={anchor} open onClose={() => setEditing(false)} label="Настроить меню вкладок" className="quick-tools-editor" placement="bottom-end">
      <strong>В меню «+»</strong>
      {tools.map(({ id, label, icon: Icon }, index) => {
        const hidden = layout.hidden.includes(id)
        return <div key={id} className="quick-tool-setting" data-hidden={hidden || undefined}
          onDragOver={e => { if (dragging.current) e.preventDefault() }}
          onDrop={e => { e.preventDefault(); if (dragging.current) move(dragging.current, index); dragging.current = null }}>
          <button type="button" className="icon-btn icon-btn-sm" draggable aria-label={'Переместить · ' + label} data-tip="Перетащите или нажмите ↑ ↓"
            onDragStart={e => { dragging.current = id; e.dataTransfer.setData('text/plain', label) }}
            onDragEnd={() => { dragging.current = null }}
            onKeyDown={e => {
              if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
              e.preventDefault()
              move(id, index + (e.key === 'ArrowUp' ? -1 : 1))
            }}><GripVertical /></button>
          {icons[id] ? <img width={15} height={15} alt="" src={icons[id]} /> : <Icon aria-hidden />}
          <span className="ellipsis">{label}</span>
          <IconButton label={(hidden ? 'Показать · ' : 'Скрыть · ') + label} icon={hidden ? <EyeOff /> : <Eye />}
            onClick={() => save({ ...layout, hidden: hidden ? layout.hidden.filter(k => k !== id) : [...layout.hidden, id] })} />
        </div>
      })}
    </Popover>}
  </div>
}
