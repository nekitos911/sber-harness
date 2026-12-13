import { createPortal } from 'react-dom'
import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { ErrorBoundary } from '../ErrorBoundary'

export type Placement = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end' | 'top-center' | 'right-start' | 'beside-parent'

interface Props {
  anchor: RefObject<HTMLElement | null>
  open: boolean
  onClose: () => void
  placement?: Placement
  preferAbove?: boolean
  /** Use the anchor as a minimum, or align both edges exactly. */
  matchWidth?: boolean | 'exact'
  className?: string
  style?: CSSProperties
  label?: string
  role?: string
  /** Element to focus when the popover opens (default: first focusable inside). */
  initialFocus?: RefObject<HTMLElement | null>
  children: ReactNode
}

const GAP = 4
const MARGIN = 8

/**
 * Anchored floating panel in the browser's top layer (the popover API), so it is never clipped by
 * scroll containers and still shows above an open <dialog>. Outside click and Esc close it; Esc returns
 * focus to the anchor. It flips above/below and stays inside the viewport.
 */
export function Popover({ anchor, open, onClose, placement = 'bottom-start', preferAbove, matchWidth, className, style, label, role = 'dialog', initialFocus, children }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const el = ref.current
    const a = anchor.current
    if (!open || !el || !a) return
    try { el.showPopover() } catch { /* already shown or unsupported: stays inline */ }
    const place = () => {
      if (!a.isConnected || a.closest('[hidden], [inert]')) { close.current(); return }
      const r = a.getBoundingClientRect()
      const column = placement === 'top-center' ? a.closest('.chat-col')?.getBoundingClientRect() : undefined
      if (column) el.style.maxWidth = Math.max(0, column.width - 24) + 'px'
      const vw = window.innerWidth
      const vh = window.innerHeight
      if (matchWidth) el.style.setProperty('--anchor-width', `${Math.max(0, Math.min(a.offsetWidth, vw - 2 * MARGIN))}px`)
      const beside = placement === 'right-start' || placement === 'beside-parent'
      const above = r.top - GAP - MARGIN
      const below = vh - r.bottom - GAP - MARGIN
      const wantTop = placement.startsWith('top')
      const preferred = wantTop ? above : below
      const other = wantTop ? below : above
      const full = Math.max(el.offsetHeight, el.scrollHeight)
      const flipped = !(preferAbove && wantTop && above >= 80) && preferred < full && preferred < other
      const top = flipped ? !wantTop : wantTop
      // The anchor can be partly outside the viewport during a resize.
      const available = Math.max(0, vh - 2 * MARGIN)
      const room = beside ? available : Math.min(available, Math.max(0, top ? above : below))
      el.style.maxHeight = `${room}px`
      el.style.setProperty('--list-room', `${Math.max(0, room - 8)}px`)
      const w = el.offsetWidth
      const h = el.offsetHeight
      let x = placement === 'top-center' ? r.left + (r.width - w) / 2 : placement.endsWith('end') ? r.right - w : r.left
      let y = top ? r.top - GAP - h : r.bottom + GAP
      if (placement === 'beside-parent') {
        const parent = a.closest('.popover')?.getBoundingClientRect() ?? r
        if (parent.right + GAP + w <= vw - MARGIN) x = parent.right + GAP
        else if (parent.left - GAP - w >= MARGIN) x = parent.left - GAP - w
        else x = Math.max(parent.right - w, Math.min(parent.left, vw - w - MARGIN))
        y = parent.top
      } else if (beside) {
        x = r.right + w - 2 <= vw - MARGIN ? r.right - 2 : r.left - w + 2
        y = r.top - 4
      }
      if (column) x = Math.max(column.left + 12, Math.min(x, column.right - w - 12))
      el.style.left = `${Math.max(MARGIN, Math.min(x, vw - w - MARGIN))}px`
      el.style.top = `${Math.max(MARGIN, Math.min(y, vh - h - MARGIN))}px`
      el.dataset.side = beside ? (x < r.left ? 'left' : 'right') : top ? 'top' : 'bottom'
    }
    place()
    const target = initialFocus?.current ?? el.querySelector<HTMLElement>('input:enabled, button:enabled, [tabindex="0"]')
    target?.focus({ preventScroll: true })
    // Resizing an observed popover to its anchor inside the same notification can loop.
    let frame: number | undefined
    const ro = new ResizeObserver(() => {
      if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; place() })
    })
    ro.observe(el)
    ro.observe(a)
    // A centred dialog moves as its data arrives and its opening scale settles.
    const dialog = a.closest('dialog')
    if (dialog) ro.observe(dialog)
    dialog?.addEventListener('animationend', place)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      ro.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
      dialog?.removeEventListener('animationend', place)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      try { el.hidePopover() } catch { /* not shown */ }
    }
  }, [open, anchor, placement, preferAbove, matchWidth, initialFocus])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchor.current?.contains(t)) return
      close.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const modal = (e.target as Element).closest?.('dialog')
      if (modal !== ref.current?.closest('dialog')) return
      const all = (modal ?? document).querySelectorAll('.popover')
      if (all.length && all[all.length - 1] !== ref.current) return // only the innermost popover closes
      e.preventDefault()
      e.stopPropagation() // an Esc for the popover must not also close the dialog or drawer under it
      close.current()
      anchor.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, anchor])

  if (!open) return null
  return (
    // React events still bubble through the component tree from the top layer: keep clicks from reaching row handlers.
    // In <body> (or the open dialog, outside of which everything is inert): fixed positioning must not depend on a
    // transformed ancestor or on a browser without the Popover API.
    createPortal(
      <div ref={ref} popover="manual" role={role} aria-label={label} className={`popover ${className ?? ''}`}
        style={matchWidth ? { ...style, minWidth: 'var(--anchor-width)', width: matchWidth === 'exact' ? 'var(--anchor-width)' : style?.width } : style}
        data-placement={placement} onClick={(e) => e.stopPropagation()}>
        <ErrorBoundary area="это меню">{children}</ErrorBoundary>
      </div>,
      anchor.current?.closest('.popover, dialog') ?? document.body,
    )
  )
}
