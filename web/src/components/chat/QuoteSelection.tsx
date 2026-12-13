import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Quote } from 'lucide-react'
import type { Message, MessageReply } from '../../types'
import { safeToolText } from '../../lib/toolRun'
import { toast } from '../../store'
import { Button } from '../ui'
import './quoteSelection.css'

type Props = { root: RefObject<HTMLElement | null>; messages: Message[]; onReply: (reply: MessageReply) => void }

function selectionIn(root: HTMLElement | null) {
  const selection = window.getSelection()
  if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  const start = range.startContainer
  const body = (start instanceof Element ? start : start.parentElement)?.closest('.msg-user > .md, .msg-assistant > .md')
  if (!body || !root.contains(body) || !body.contains(range.endContainer)) return
  const id = body.closest<HTMLElement>('.msg-wrap')?.dataset.mid
  const text = selection.toString().trim().replace(/\s+/gu, ' ')
  if (!text || !id) return
  const rect = range.getBoundingClientRect()
  if (rect.height) return { id, text, rect }
}

export function QuoteSelection({ root, messages, onReply }: Props) {
  const [picked, setPicked] = useState<ReturnType<typeof selectionIn>>()
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    let frame = 0
    const clear = () => { cancelAnimationFrame(frame); setPicked(undefined) }
    const read = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => setPicked(selectionIn(root.current)))
    }
    const reposition = () => { if (button.current) read() }
    const key = (event: KeyboardEvent) => {
      if (!button.current || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
      if (event.key === 'Escape') {
        event.preventDefault()
        clear()
      }
      if (event.key === 'Tab' && !event.shiftKey && document.activeElement !== button.current) {
        event.preventDefault()
        button.current.focus({ preventScroll: true })
      }
    }
    document.addEventListener('selectionchange', read)
    document.addEventListener('keydown', key)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', read)
      document.removeEventListener('keydown', key)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [root])

  useLayoutEffect(() => {
    const el = button.current
    if (!el || !picked) return
    const pane = root.current?.closest('.chat-scroll')?.getBoundingClientRect()
    if (!pane || picked.rect.bottom <= pane.top || picked.rect.top >= pane.bottom) {
      setPicked(undefined)
      return
    }
    const { left, right, top, bottom } = picked.rect
    const x = (left + right - el.offsetWidth) / 2
    const above = top - el.offsetHeight - 8
    el.style.left = Math.max(pane.left + 8, Math.min(x, pane.right - el.offsetWidth - 16)) + 'px'
    el.style.top = Math.max(pane.top + 4, Math.min(above >= pane.top + 4 ? above : bottom + 8, pane.bottom - el.offsetHeight - 4)) + 'px'
  }, [picked, root])

  if (!picked) return null
  const source = messages.find(m => m.id === picked.id)
  if (!source || (source.kind !== 'assistant' && source.kind !== 'user') ||
      source.kind === 'user' && (source.options?.length || source.from && source.from !== 'user')) return null
  const author = source.kind
  const add = () => {
    const raw = source.displayText || source.text
    const safe = safeToolText(raw)
    const excerpt = safeToolText(picked.text)
    if (safe !== raw && !safe.replace(/\s+/gu, ' ').includes(excerpt)) {
      toast('Выделите фрагмент без скрытых данных', 'info')
      return
    }
    const text = excerpt.slice(0, 960).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
    onReply({ id: picked.id, author, turn: source.turn, text, excerpt: true })
    window.getSelection()?.removeAllRanges()
    setPicked(undefined)
  }
  return createPortal(<Button ref={button} className="quote-selection" size="sm" icon={<Quote />}
    onMouseDown={event => event.preventDefault()} onClick={add} onBlur={() => setPicked(undefined)}>
    {picked.text.length > 960 ? 'Добавить первые 960 знаков' : 'Добавить в чат'}
  </Button>, document.body)
}
