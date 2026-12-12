import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

// Prefer the control's own description over a tooltip belonging to its parent row.
const TARGET = '[data-tip], button, [role="button"], [role="tab"], [role="combobox"]'
const MUTATING = '.btn-primary, .composer-send, [data-mutates]' // same as App: blocked while offline
const offline = () => document.querySelector('.app')?.getAttribute('data-conn') === 'closed'

export function TooltipLayer() {
  const ref = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<{ text: string; el: HTMLElement } | null>(null)

  useEffect(() => {
    let timer = 0
    let current: HTMLElement | null = null
    let pressed: HTMLElement | null = null
    const show = (el: HTMLElement, pointer = false) => {
      const blocked = offline() && el.matches(MUTATING)
      if (el.matches('[aria-expanded="true"], input, textarea, [data-tip-off]')) { hide(); return }
      if (el === current || el === pressed) return
      hide()
      const text = blocked ? 'Нет связи с сервером' : el.dataset.tip || (!el.textContent?.trim() && el.getAttribute('aria-label'))
      if (!text) return
      const trunc = el.hasAttribute('data-tip-trunc')
      if (trunc) {
        const selector = '.label, .ellipsis, .tab-title, .option-label'
        const label = el.matches(selector) ? el : el.querySelector<HTMLElement>(selector)
        if (!label || label.scrollWidth <= label.clientWidth) return
      }
      current = el
      timer = window.setTimeout(() => { if (el.isConnected && !el.matches('[aria-expanded="true"]') && (!pointer || el.matches(':hover'))) setTip({ text, el }) }, pointer ? 850 : 650)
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
    const key = () => hide()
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
    if (tip.text !== owner.getAttribute('aria-label')) owner.setAttribute('aria-describedby', [...described, el.id].join(' '))
    const r = owner.getBoundingClientRect()
    const w = el.offsetWidth
    const h = el.offsetHeight
    const above = r.top >= h + 14 || r.top > innerHeight - r.bottom
    const y = above ? r.top - h - 6 : r.bottom + 6
    el.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`
    el.style.left = `${Math.max(8, Math.min(r.left + (r.width - w) / 2, innerWidth - w - 8))}px`
    el.dataset.side = above ? 'top' : 'bottom'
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
