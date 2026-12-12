import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { Button, Checkbox, Dialog } from './ui'

const options = [
  ['background', 'Оставить в фоне', 'Агенты продолжат работу без окна и значка.'],
  ['tray', 'Свернуть в трей', 'Агенты продолжат работу. Нажмите на значок, чтобы вернуться.'],
  ['drain', 'Завершить очередь и выйти', 'Дождаться выполнения принятых задач.'],
  ['stop', 'Остановить работу и выйти', 'Нужно подтверждение перед остановкой.'],
]

export function DesktopCloseDialog() {
  const desktop = useStore(s => s.desktop)
  const [prompt, setPrompt] = useState<{ id: number; phase: 'ask' | 'stop' } | null>(null)
  const [remember, setRemember] = useState(false)
  const [choice, setChoice] = useState('background')
  useEffect(() => desktop?.onClosePrompt?.(({ id, phase }) => {
    if (phase === 'dismiss') { setPrompt(null); return }
    if (phase === 'ask') { setChoice('background'); setRemember(false) }
    setPrompt({ id, phase })
    void desktop.closeResponse?.(id, 'shown')
  }), [desktop])
  if (!prompt) return null
  const stop = prompt.phase === 'stop'
  const reply = (action: string) => {
    setPrompt(null)
    void desktop?.closeResponse?.(prompt.id, action, remember)
  }
  return <div onKeyDownCapture={e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); reply('cancel') }
  }}><Dialog key={prompt.id} title={stop ? 'Остановить работу и выйти?' : 'Что сделать при закрытии окна?'}
    cancelLabel="Остаться" submitLabel={stop ? 'Остановить и выйти' : options.find(([value]) => value === choice)?.[1] ?? 'Закрыть'} danger={stop}
    extraAction={stop && <Button size="lg" variant="ghost" onClick={() => reply('options')}>Другие варианты</Button>}
    onClose={() => reply('cancel')} onSubmit={() => reply(stop ? 'confirm-stop' : choice)}>
    {stop ? <p>Остановятся агенты, терминалы и сервер Harness.</p> :
      <><fieldset className="field desktop-close-choices"><legend className="sr-only">Действие при закрытии</legend>
        {options.map(([value, label, hint]) => <label key={value} className="checkbox">
          <input type="radio" name="desktop-close" value={value} checked={value === choice}
            data-initial-focus={value === 'background' || undefined} onChange={() => setChoice(value)} />
          <span>{label}<small>{hint}</small></span>
        </label>)}
      </fieldset>
      <Checkbox checked={remember} onChange={setRemember}>Запомнить выбор</Checkbox>
      </>}
  </Dialog></div>
}
