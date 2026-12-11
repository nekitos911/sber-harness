import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { Button, Dialog } from './ui'

const options = [
  ['background', 'Продолжить в фоне'],
  ['tray', 'Оставить значок в трее'],
  ['drain', 'Завершить очередь и выйти'],
  ['stop', 'Остановить работу и выйти'],
]

export function DesktopCloseDialog() {
  const desktop = useStore(s => s.desktop)
  const [prompt, setPrompt] = useState<{ id: number; phase: 'ask' | 'stop' } | null>(null)
  const [choice, setChoice] = useState('background')
  useEffect(() => desktop?.onClosePrompt?.(({ id, phase }) => {
    if (phase === 'dismiss') { setPrompt(null); return }
    setChoice('background')
    setPrompt({ id, phase })
    void desktop.closeResponse?.(id, 'shown')
  }), [desktop])
  if (!prompt) return null
  const stop = prompt.phase === 'stop'
  const reply = (action: string) => {
    setPrompt(null)
    void desktop?.closeResponse?.(prompt.id, action)
  }
  return <div onKeyDownCapture={e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); reply('cancel') }
  }}><Dialog key={prompt.id} title={stop ? 'Остановить работу и выйти?' : 'Что сделать при закрытии окна?'}
    cancelLabel="Остаться" submitLabel={stop ? 'Остановить и выйти' : 'Продолжить'} danger={stop}
    extraAction={stop && <Button size="lg" variant="ghost" onClick={() => reply('options')}>Другие варианты</Button>}
    onClose={() => reply('cancel')} onSubmit={() => reply(stop ? 'confirm-stop' : choice)}>
    {stop ? <p>Остановятся агенты, терминалы и сервер Harness.</p> :
      <fieldset className="field sbp-radio-list"><legend className="sr-only">Действие при закрытии</legend>
        {options.map(([value, label]) => <label key={value} className="checkbox">
          <input type="radio" name="desktop-close" value={value} checked={value === choice}
            data-initial-focus={value === 'background' || undefined} onChange={() => setChoice(value)} />
          {label}
        </label>)}
      </fieldset>}
  </Dialog></div>
}
