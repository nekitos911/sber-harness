import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, Minus, Plus, RotateCcw, Settings } from 'lucide-react'
import { isMac, shortcut } from '../../lib/keys'
import { TabVisible } from '../../lib/live'
import {
  chatWidths, chatZoomKey, chatZoomWheel, defaultAppearance, maxSize, minSize, readAppearance, textSize,
  type ChatAppearance, type ChatWidth,
} from '../../lib/chatAppearance'
import { IconButton, Popover } from '../ui'
import './chat-appearance.css'

const storageKey = 'harness.chat.appearance'
let unsaved: ChatAppearance | null = null
function load() {
  if (unsaved) return unsaved
  try { return readAppearance(localStorage.getItem(storageKey)) } catch { return defaultAppearance }
}

const actions = [
  { step: 1, label: 'Увеличить', key: '=', Icon: Plus, limit: maxSize },
  { step: -1, label: 'Уменьшить', key: '-', Icon: Minus, limit: minSize },
  { step: 0, label: 'Сбросить', key: '0', Icon: RotateCcw, limit: defaultAppearance.size },
]

export function ChatAppearanceButton() {
  return useContext(TabVisible) ? <Appearance /> : null
}

function Appearance() {
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const initialFocus = useRef<HTMLElement>(null)
  const [open, setOpen] = useState(false)
  const [view, setView] = useState(load)
  const current = useRef(view)

  useLayoutEffect(() => {
    const chat = anchor.current?.closest<HTMLElement>('.chat')
    if (!chat) return
    chat.dataset.readingWidth = view.width
    chat.style.setProperty('--chat-text-size', view.size + 'px')
    // The composer normally recalculates its height only on a draft or container width change.
    const input = chat.querySelector<HTMLTextAreaElement>('.composer-input')
    if (input) {
      input.style.height = 'auto'
      input.style.height = input.scrollHeight + 'px'
      input.style.overflowY = input.scrollHeight > input.clientHeight ? 'auto' : 'hidden'
      if (input.selectionStart === input.value.length) input.scrollTop = input.scrollHeight
    }
  }, [view])

  function apply(next: ChatAppearance) {
    current.current = next
    setView(next)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
      unsaved = null
    } catch { unsaved = next }
  }
  function resize(step: number) {
    const size = textSize(current.current.size, step)
    if (size !== current.current.size) apply({ ...current.current, size })
  }

  useEffect(() => {
    const chat = anchor.current?.closest<HTMLElement>('.chat')
    if (!chat) return
    function sync(event: StorageEvent) {
      if (event.storageArea !== localStorage || event.key !== storageKey && event.key !== null) return
      unsaved = null
      current.current = readAppearance(event.newValue)
      setView(current.current)
    }
    function keydown(event: KeyboardEvent) {
      const step = chatZoomKey(event, isMac)
      if (step === null || document.querySelector('dialog[open]')) return
      const target = event.target
      if (target instanceof Node && target !== document && target !== document.body && !chat?.contains(target) &&
          !panel.current?.contains(target) && target !== chat?.closest('.tabpanel')) return
      event.preventDefault()
      resize(step)
    }
    let last = -Infinity
    let direction = 0
    function wheel(event: WheelEvent) {
      const step = chatZoomWheel(event, isMac)
      if (step === null) return
      event.preventDefault()
      // A touchpad can emit dozens of small deltas per gesture.
      if (event.deltaMode === 0 && Math.abs(event.deltaY) < 40 && step === direction && event.timeStamp - last < 90) return
      last = event.timeStamp
      direction = step
      resize(step)
    }
    chat.addEventListener('wheel', wheel, { passive: false })
    document.addEventListener('keydown', keydown)
    window.addEventListener('storage', sync)
    return () => {
      chat.removeEventListener('wheel', wheel)
      document.removeEventListener('keydown', keydown)
      window.removeEventListener('storage', sync)
    }
  }, [])

  return <>
    <IconButton ref={anchor} label="Вид чата" icon={<Settings aria-hidden />} aria-haspopup="dialog"
      aria-expanded={open} noTip={open} onMouseDown={e => e.preventDefault()}
      onClick={e => {
        initialFocus.current = e.detail && document.activeElement instanceof HTMLElement ? document.activeElement : null
        setOpen(!open)
      }} />
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="bottom-end"
      initialFocus={initialFocus} label="Вид чата" className="chat-appearance">
      <div ref={panel} onMouseDown={e => e.preventDefault()}>
        <div className="chat-appearance-heading">Размер текста <output className="num">{view.size} пикс.</output></div>
        {actions.map(({ step, key, label, Icon, limit }) => (
          <button type="button" className="chat-appearance-row" key={key} aria-disabled={view.size === limit}
            aria-keyshortcuts={(isMac ? 'Meta+' : 'Control+') + key} onClick={() => resize(step)}>
            <Icon aria-hidden />{label}<kbd>{shortcut(key)}</kbd>
          </button>
        ))}
        <fieldset>
          <legend className="chat-appearance-heading">Ширина</legend>
          {(Object.keys(chatWidths) as ChatWidth[]).map(width => (
            <label key={width} className="chat-appearance-row">
              <input type="radio" name="chat-width" checked={view.width === width}
                onChange={() => apply({ ...view, width })} />
              <Check aria-hidden />{chatWidths[width]}
            </label>
          ))}
        </fieldset>
      </div>
    </Popover>
  </>
}
