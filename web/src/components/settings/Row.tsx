import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { Info } from 'lucide-react'
import { Button, Popover } from '../ui'
import { discardInvalidSetting, retrySetting } from '../../lib/settingsAutosave'
import { validationError, type Edit } from '../../lib/settingsQueue'
import { useStore } from '../../store'

export const SaveErrors = createContext<Edit[]>([])

export function SaveError({ edit, showLabel }: { edit: Edit; showLabel?: boolean }) {
  const scope = useStore(s => edit.path[0] === 'agents'
    ? s.agents.find(a => a.id === edit.path[1])?.label ?? edit.path[1]
    : s.workspaces.find(w => edit.path.includes(w.id))?.name)
  const invalid = validationError(edit)
  return <div className="settings-save-error">
    <span role="alert">{showLabel && <><strong>{scope && scope + ' · '}{edit.label || edit.path.at(-1)}.</strong> </>}{invalid ?? edit.error}</span>
    {invalid ? <Button size="sm" onClick={() => discardInvalidSetting(edit)}>Вернуть сохранённое</Button>
      : <Button size="sm" onClick={() => retrySetting(edit)}>Повторить</Button>}
  </div>
}

export function SettingHelp({ label, children }: { label: string; children: ReactNode }) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return <>
    <button ref={button} className="setting-info icon-btn icon-btn-sm" type="button" aria-label={'Справка · ' + label} data-tip-off
      aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(v => !v)}><Info aria-hidden /></button>
    {open && <Popover anchor={button} open onClose={() => setOpen(false)} label={label} className="setting-help">
      {typeof children === 'string' ? children : <><strong>{label}</strong><div>{children}</div></>}
    </Popover>}
  </>
}

export function Row({ label, hint, error, children, wide, search, scope, field }: {
  label: ReactNode; hint?: ReactNode; error?: string; children: ReactNode; wide?: boolean
  search?: string; scope?: boolean; field?: string[]
}) {
  const secondary = typeof hint === 'string' && typeof label === 'string' && hint.length > 35 &&
    !/подтверждени|удалять|хранить|песочниц|изоляция|полный доступ|права/i.test(label)
  const edits = useContext(SaveErrors).filter((edit) => field
    ? field.length === edit.path.length && field.every((key, index) => key === edit.path[index])
    : typeof label === 'string' && label === edit.label)
  return (
    <div className="set-row" data-wide={wide || undefined} data-search={search} data-setting-scope={scope || undefined}>
      <div className="set-label">
        <span>{label}{secondary && <SettingHelp label={label}>{hint}</SettingHelp>}</span>
        {hint && <span className="set-hint" hidden={secondary}>{hint}</span>}
      </div>
      <div className="set-control">
        {children}
        {edits.map((edit) => <SaveError key={edit.path.join('.')} edit={edit} />)}
        {error && !edits.length && <span className="field-error" role="alert">{error}</span>}
      </div>
    </div>
  )
}
