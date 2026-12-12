import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { Info } from 'lucide-react'
import { Button, Popover } from '../ui'
import { retrySetting } from '../../lib/settingsAutosave'
import type { Edit } from '../../lib/settingsQueue'

export const SaveErrors = createContext<Edit[]>([])

export function SaveError({ edit, showLabel }: { edit: Edit; showLabel?: boolean }) {
  return <div className="settings-save-error">
    <span role="alert">{showLabel && <><strong>{edit.label || edit.path.at(-1)}.</strong> </>}{edit.error}</span>
    <Button size="sm" onClick={() => retrySetting(edit)}>Повторить</Button>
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

export function Row({ label, hint, error, children, wide }: { label: ReactNode; hint?: ReactNode; error?: string; children: ReactNode; wide?: boolean }) {
  const secondary = typeof hint === 'string' && typeof label === 'string' && hint.length > 35 &&
    !/подтверждени|удалять|хранить|песочниц|изоляция|полный доступ|права/i.test(label)
  const edits = useContext(SaveErrors).filter((edit) => typeof label === 'string' && label === edit.label)
  return (
    <div className="set-row" data-wide={wide || undefined}>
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
