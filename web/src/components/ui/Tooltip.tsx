import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

// Prefer the control's own description over a tooltip belonging to its parent row.
const TARGET = '[data-tip], button, [role="button"], [role="tab"], [role="combobox"]'
const MUTATING = '.btn-primary, .composer-send, [data-mutates]' // same as App: blocked while offline
const offline = () => document.querySelector('.app')?.getAttribute('data-conn') === 'closed'

function tipText(el: HTMLElement) {
  if (offline() && el.matches(MUTATING)) return 'Нет связи с сервером'
  const visible = el.textContent?.trim()
  const text = el.dataset.tip || (!visible && el.getAttribute('aria-label'))
  if (!text) return
  if (el.hasAttribute('data-tip-trunc') || (text === visible && !el.querySelector('.sr-only'))) {
    const label = el.querySelector<HTMLElement>('.label, .ellipsis, .tab-title, .option-label') ?? el
    if (label.clientWidth && getComputedStyle(label).fontSize !== '0px' &&
        label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight) return
  }
  return text
}

export function TooltipLayer() {
  const ref = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<{ text: string; el: HTMLElement } | null>(null)

  useEffect(() => {
    let timer = 0
    let current: HTMLElement | null = null
    let pressed: HTMLElement | null = null
    const show = (el: HTMLElement, pointer = false) => {
      if (el.matches('[aria-expanded="true"], input, textarea, [data-tip-off]')) { hide(); return }
      if (el === current || el === pressed) return
      hide()
      current = el
      // Measure only after the pointer settles, when the row and its actions have their final widths.
      timer = window.setTimeout(() => {
        if (!el.isConnected || el.matches('[aria-expanded="true"]') || (pointer && !el.matches(':hover'))) return
        const text = tipText(el)
        if (text) setTip({ text, el })
      }, pointer ? 850 : 650)
    }
    const hide = () => {
      window.clearTimeout(timer)
      current = null
      setTip(null)
    }
    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return
      const el = (e.target as Element).closest<HTMLElement>(offline() ? `${MUTATING}, ${TARGET}` : TARGET)
      if (pressed && el !== pressed) pressed = null // left what was clicked: its tooltip may come back next time
      if (el) show(el, true)
      else if (current) hide()
    }
    const out = (e: PointerEvent) => { if (!e.relatedTarget) hide() }
    const focus = (e: FocusEvent) => {
      const el = (e.target as Element).closest?.<HTMLElement>(TARGET)
      if (el && el.matches(':focus-visible')) show(el)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ref.current) {
        pressed = current
        e.preventDefault()
        e.stopPropagation()
      } else if (e.key === 'Tab') pressed = null
      hide()
    }
    document.addEventListener('pointerover', over)
    document.addEventListener('pointerout', out)
    // a click hides the tooltip, and it stays hidden while the pointer is still on what was clicked
    const down = (e: PointerEvent) => { pressed = (e.target as Element).closest?.<HTMLElement>(TARGET) ?? null; hide() }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('focusin', focus)
    document.addEventListener('focusout', hide)
    document.addEventListener('keydown', key, true)
    window.addEventListener('resize', hide)
    window.addEventListener('blur', hide)
    window.addEventListener('scroll', hide, true)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('pointerover', over)
      document.removeEventListener('pointerout', out)
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('focusin', focus)
      document.removeEventListener('focusout', hide)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('resize', hide)
      window.removeEventListener('blur', hide)
      window.removeEventListener('scroll', hide, true)
    }
  }, [])

  useLayoutEffect(() => {
    const el = ref.current
    if (!tip || !el) return
    if (!tip.el.isConnected) { setTip(null); return }
    try { el.showPopover() } catch { /* unsupported: inline */ }
    const owner = tip.el
    const described = owner.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? []
    const alreadyNamed = owner.hasAttribute('data-tip-trunc') ||
      [owner.getAttribute('aria-label'), owner.getAttribute('aria-description'), owner.textContent?.trim()].includes(tip.text) ||
      described.some(id => document.getElementById(id)?.textContent === tip.text)
    if (!alreadyNamed) {
      owner.setAttribute('aria-describedby', [...described, el.id].join(' '))
    }
    const r = owner.getBoundingClientRect()
    const dock = owner.closest('.sidebar, .wpanel')?.getBoundingClientRect()
    const right = dock && innerWidth - dock.right >= 200
    const left = dock && dock.left >= 200
    if (dock && (right || left)) el.style.maxWidth = `${Math.min(360, (right ? innerWidth - dock.right : dock.left) - 14)}px`
    const w = el.offsetWidth
    const h = el.offsetHeight
    const belowMessage = owner.closest('.msg-actions') && r.bottom + h + 14 <= innerHeight
    const above = !belowMessage && (r.top >= h + 14 || r.top > innerHeight - r.bottom)
    const list = !right && !left && owner.closest('.sidebar .tree, .wpanel-body, .cq-items, .chat-activity-list, [role="table"]')?.getBoundingClientRect()
    const y = right || left ? r.top + (r.height - h) / 2
      : list && list.top >= h + 14 ? list.top - h - 6
      : above ? r.top - h - 6 : r.bottom + 6
    const x = right ? dock.right + 6 : left ? dock.left - w - 6 : r.left + (r.width - w) / 2
    el.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`
    el.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`
    el.dataset.side = right ? 'right' : left ? 'left' : above ? 'top' : 'bottom'
    const observer = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) setTip(null) })
    observer.observe(owner)
    return () => {
      observer.disconnect()
      const remaining = (owner.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== el.id)
      if (remaining.length) owner.setAttribute('aria-describedby', remaining.join(' '))
      else owner.removeAttribute('aria-describedby')
      try { el.hidePopover() } catch { /* not shown */ }
    }
  }, [tip])

  if (!tip) return null
  return createPortal(
    <div ref={ref} id="harness-tooltip" popover="manual" role="tooltip" className="tooltip">{tip.text}</div>,
    tip.el.closest('dialog') ?? document.body,
  )
}
