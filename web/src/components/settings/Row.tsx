import { createContext, useContext, type ReactNode } from 'react'
import { Button } from '../ui'
import { retrySetting } from '../../lib/settingsAutosave'
import type { Edit } from '../../lib/settingsQueue'

export const SaveErrors = createContext<Edit[]>([])

export function SaveError({ edit, showLabel }: { edit: Edit; showLabel?: boolean }) {
  return <div className="settings-save-error">
    <span role="alert">{showLabel && <><strong>{edit.label || edit.path.at(-1)}.</strong> </>}{edit.error}</span>
    <Button size="sm" onClick={() => retrySetting(edit)}>Повторить</Button>
  </div>
}

export function Row({ label, hint, error, children, wide }: { label: ReactNode; hint?: ReactNode; error?: string; children: ReactNode; wide?: boolean }) {
  const edits = useContext(SaveErrors).filter((edit) => typeof label === 'string' && label === edit.label)
  return (
    <div className="set-row" data-wide={wide || undefined}>
      <div className="set-label">
        <span>{label}</span>
        {hint && <span className="set-hint">{hint}</span>}
      </div>
      <div className="set-control">
        {children}
        {edits.map((edit) => <SaveError key={edit.path.join('.')} edit={edit} />)}
        {error && !edits.length && <span className="field-error" role="alert">{error}</span>}
      </div>
    </div>
  )
}
