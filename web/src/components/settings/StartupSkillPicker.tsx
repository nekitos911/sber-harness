import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ScrollList } from '../ScrollList'
import { Button } from '../ui'
import { Modal } from '../ui/Dialog'
import './StartupSkillPicker.css'

const limit = 12

export function StartupSkillPicker({ choices, value, onSave }: {
  choices: string[]
  value: string[]
  onSave: (value: string[]) => void
}) {
  const [draft, setDraft] = useState<string[] | null>(null)
  const [listed, setListed] = useState<string[]>([])
  const available = new Set(choices)
  const canSave = draft !== null && draft.length <= limit &&
    JSON.stringify(draft) !== JSON.stringify(value) &&
    draft.every(name => available.has(name) || value.includes(name))
  return <>
    <div className="startup-skill-setting">
      <div>
        <strong>Навыки для новых чатов</strong>
        <div className="muted startup-skill-summary" title={value.join(', ')}>
          {value.join(', ') || 'Стартовые навыки не выбраны'}
        </div>
      </div>
      <Button size="sm" aria-label="Настроить стартовые навыки" onClick={() => {
        setListed([...new Set([...value, ...choices])])
        setDraft([...new Set(value)])
      }}>Настроить</Button>
    </div>
    {draft && createPortal(<Modal title="Навыки для новых чатов" submitLabel="Сохранить" disabled={!canSave}
      onClose={() => setDraft(null)} onSubmit={() => { onSave(draft); setDraft(null) }}>
      <div className="startup-skill-dialog" onKeyDown={event => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'search') {
          event.preventDefault()
        }
      }}>
        <p>Выбранные навыки передаются с первым обычным сообщением в новом чате. Для автоподбора действуют ограничения по путям, ролям и этапам.</p>
        <p className="muted" role="status">Выбрано {draft.length} из {limit}</p>
        <ScrollList items={listed} size={8} search={{ label: 'Поиск навыка', text: name => name }} render={name => {
          const checked = draft.includes(name)
          const unavailable = !available.has(name)
          return <label className="startup-skill-choice" key={name}>
            <input type="checkbox" checked={checked}
              disabled={!checked && (draft.length >= limit || unavailable && !value.includes(name))}
              onChange={() => setDraft(checked ? draft.filter(item => item !== name) : [...draft, name])} />
            <span>{name}{unavailable && <small className="muted"> · Сейчас недоступна</small>}</span>
          </label>
        }} />
      </div>
    </Modal>, document.body)}
  </>
}
