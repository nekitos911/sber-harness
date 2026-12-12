import { memo, useId, useState } from 'react'
import { BookOpen, Braces, ChartColumn, Check, Database, Folder, FolderGit2, Globe, RotateCcw } from 'lucide-react'
import type { Workspace } from '../types'
import { projectInitial, type ProjectIconPrefs } from '../lib/sidebarPrefs'
import { setProjectName, setSbPrefs, useSbPrefs } from './WorkspaceParams'
import { Button, Dialog } from './ui'
import './ProjectIdentity.css'

export function ProjectNameDialog({ path, original, current, onSubmit, onClose }: {
  path: string; original: string; current?: string; onSubmit: (alias: string) => void; onClose: () => void
}) {
  const rename = current !== undefined
  const [name, setName] = useState(current ?? '')
  const hint = useId()
  return <Dialog title={rename ? 'Переименовать проект' : 'Подключить проект'} submitLabel={rename ? 'Сохранить' : 'Подключить'}
    onSubmit={() => onSubmit(name.trim())} onClose={onClose}>
    <p className="project-name-path"><Folder aria-hidden /><span>{path}</span></p>
    <div className="field">
      <label className="field">Название в Harness
        <input className="input" placeholder={original} maxLength={100} value={name} onChange={e => setName(e.target.value)}
          aria-describedby={hint} />
      </label>
      <p className="field-hint" id={hint}>
        {rename ? `Очистите поле, чтобы вернуть «${original}».` : 'Оставьте поле пустым, чтобы использовать имя папки.'} Путь на диске не изменится.
      </p>
    </div>
  </Dialog>
}

const symbols = [
  ['auto', 'Стандартный'], ['letters', 'Первая буква'], ['code', 'Код'], ['data', 'База данных'],
  ['web', 'Сайт'], ['book', 'Документы'], ['chart', 'Отчёты'],
] as const
const colors = [
  ['auto', 'Стандартный'], ['blue', 'Синий'], ['teal', 'Бирюзовый'], ['green', 'Зелёный'],
  ['amber', 'Янтарный'], ['rose', 'Розовый'], ['purple', 'Фиолетовый'],
] as const
const icons = { code: Braces, data: Database, web: Globe, book: BookOpen, chart: ChartColumn }
const standard: ProjectIconPrefs = { symbol: 'auto', color: 'auto' }

function Glyph({ workspace, name, symbol }: { workspace: Workspace; name: string; symbol: ProjectIconPrefs['symbol'] }) {
  const Default = workspace.isGit && workspace.kind !== 'folder' && workspace.kind !== 'root' ? FolderGit2 : Folder
  if (symbol === 'letters') {
    const initial = projectInitial(name)
    if (initial) return <span className="project-initial" aria-hidden>{initial}</span>
  }
  const Icon = symbol === 'auto' || symbol === 'letters' ? Default : icons[symbol] ?? Default
  return <Icon aria-hidden />
}

export const ProjectIcon = memo(function ProjectIcon({ workspace }: { workspace: Workspace }) {
  const { projectIcons, projectNames } = useSbPrefs()
  const { symbol, color } = projectIcons?.[workspace.id] ?? standard
  return <span className="project-icon" data-color={color} aria-hidden>
    <Glyph workspace={workspace} name={projectNames[workspace.id] || workspace.name} symbol={symbol} />
  </span>
})

export function ProjectIdentity({ workspace }: { workspace: Workspace }) {
  const { projectNames, projectIcons } = useSbPrefs()
  const { id, name } = workspace
  const hint = useId()
  const alias = projectNames[id] ?? ''
  const selected = projectIcons?.[id] ?? standard
  const update = (patch: Partial<ProjectIconPrefs>) => {
    const next = { ...selected, ...patch }
    const icons = { ...projectIcons, [id]: next }
    if (next.symbol === 'auto' && next.color === 'auto') delete icons[id]
    setSbPrefs({ projectIcons: icons })
  }
  return <section className="settings-section project-identity">
    <h2>Название и значок</h2>
    <div className="set-card project-identity-card">
      <div className="field">
        <label className="field">Название в Harness
          <input key={id + ':' + alias} className="input" defaultValue={alias} placeholder={name} maxLength={100}
            aria-describedby={hint} onBlur={e => {
              const value = e.currentTarget.value.trim()
              e.currentTarget.value = value
              if (value !== alias) setProjectName(id, value)
            }} onKeyDown={e => {
              if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return
              e.preventDefault()
              e.stopPropagation()
              if (e.key === 'Escape') e.currentTarget.value = alias
              e.currentTarget.blur()
            }} />
        </label>
        <p id={hint} className="field-hint">Путь на диске не изменится. Очистите поле, чтобы вернуть «{name}».</p>
      </div>
      <div className="project-icon-head">
        <ProjectIcon workspace={workspace} /><span>Значок проекта</span>
        <Button size="sm" disabled={!projectIcons?.[id]} onClick={() => update(standard)} aria-label="Сбросить значок и цвет">
          <RotateCcw aria-hidden />Сбросить
        </Button>
      </div>
      <div className="project-icon-choices" data-color={selected.color}>
        <fieldset><legend>Вид</legend>
          {symbols.map(([value, label]) => <label key={value} data-tip={label}>
            <input type="radio" name={hint + '-symbol'} aria-label={label} checked={selected.symbol === value}
              onChange={() => update({ symbol: value })} />
            <Glyph workspace={workspace} name={alias || name} symbol={value} />
          </label>)}
        </fieldset>
        <fieldset><legend>Цвет</legend>
          {colors.map(([value, label]) => <label key={value} data-tip={label} data-color={value}>
            <input type="radio" name={hint + '-color'} aria-label={label} checked={selected.color === value}
              onChange={() => update({ color: value })} />
            {selected.color === value && <Check aria-hidden />}
          </label>)}
        </fieldset>
      </div>
    </div>
  </section>
}
