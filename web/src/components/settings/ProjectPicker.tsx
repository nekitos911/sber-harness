import { useRef, useState } from 'react'
import { Check, ChevronDown, FolderGit2, FolderPlus } from 'lucide-react'
import { openDialog } from '../../store'
import { Button, ComboList, Popover } from '../ui'
import '../../styles/project-git.css'

interface Project { id: string; name: string; cwd: string }

export function ProjectPath({ path }: { path: string }) {
  return <span className="git-path mono" tabIndex={0} data-tip={path} dir="rtl"><bdi dir="ltr">{path}</bdi></span>
}

export function ProjectPicker({ projects, selected, onSelect }: {
  projects: Project[]
  selected: string
  onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const current = projects.find(p => p.id === selected) ?? projects[0]
  if (!current) return <div className="git-empty">
    <p>Добавьте проект, чтобы выбрать его базовую ветку и настроить проверку изменений.</p>
    <Button size="sm" icon={<FolderPlus />} onClick={() => openDialog({ kind: 'workspace', stay: true })}>Добавить проект</Button>
  </div>
  const close = () => setOpen(false)
  return <div className="git-project-picker">
    {projects.length === 1
      ? <strong><FolderGit2 aria-hidden />{current.name}</strong>
      : <button type="button" className="select-trigger" ref={anchor} aria-haspopup="dialog" aria-expanded={open}
          aria-label={`Выбрать проект. Сейчас ${current.name}`} onClick={() => setOpen(!open)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true) }
          }}>
          <FolderGit2 aria-hidden /><span className="select-value">{current.name}</span><ChevronDown className="select-chev" aria-hidden />
        </button>}
    <ProjectPath path={current.cwd} />
    <Popover anchor={anchor} open={open && projects.length > 1} onClose={close} label="Выбор проекта" className="git-project-menu" matchWidth="exact">
      {open && <ComboList label="Проекты" placeholder="Название или путь" items={projects.map(p => ({
        key: p.id, text: `${p.name} ${p.cwd}`,
        node: <>
          <span className="option-main" data-tip={p.cwd}>
            <span className="option-label">{p.name}</span>
            <span className="git-path mono" dir="rtl"><bdi dir="ltr">{p.cwd}</bdi></span>
          </span>
          {p.id === current.id && <Check className="option-check" aria-label="Текущий проект" />}
        </>,
        onSelect: () => { onSelect(p.id); close(); anchor.current?.focus({ preventScroll: true }) },
      }))} />}
    </Popover>
  </div>
}
