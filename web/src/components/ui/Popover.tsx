import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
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
  onPosition?: () => void
  children: ReactNode
}

const GAP = 4
const MARGIN = 8

function setRoom(el: HTMLElement, height: number) {
  el.style.maxHeight = `${Math.max(0, height)}px`
  el.style.setProperty('--list-room', `${Math.max(0, height - 8)}px`)
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max))
}

/**
 * Anchored floating panel in the browser's top layer (the popover API), so it is never clipped by
 * scroll containers and still shows above an open <dialog>. Outside click and Esc close it; Esc returns
 * focus to the anchor. It flips above/below and stays inside the viewport.
 */
export function Popover({ anchor, open, onClose, placement = 'bottom-start', preferAbove, matchWidth, className, style, label, role = 'dialog', initialFocus, onPosition, children }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const el = ref.current
    const a = anchor.current
    if (!open || !el || !a) return
    try { el.showPopover() } catch { /* already shown or unsupported: stays inline */ }
    const column = placement === 'top-center' ? a.closest('.chat-col') : null
    const parent = placement === 'beside-parent' ? a.closest('.popover') : null
    const dialog = a.closest('dialog')
    let revision = 0
    const place = async () => {
      const current = ++revision
      const valid = () => current === revision && anchor.current === a && el.isConnected && a.isConnected
      if (!a.isConnected || a.closest('[hidden], [inert]')) { close.current(); return }
      const vw = window.innerWidth
      const vh = window.innerHeight
      const available = vh - 2 * MARGIN
      const bounds = column?.getBoundingClientRect()
      if (bounds) el.style.maxWidth = Math.max(0, bounds.width - 24) + 'px'
      if (matchWidth) el.style.setProperty('--anchor-width', `${clamp(a.offsetWidth, 0, vw - 2 * MARGIN)}px`)

      if (placement === 'right-start' || placement === 'beside-parent') {
        // Submenus overlap their row or align to the whole parent, including the narrow-screen fallback.
        setRoom(el, available)
        const r = a.getBoundingClientRect()
        const w = el.offsetWidth
        let x = r.right + w - 2 <= vw - MARGIN ? r.right - 2 : r.left - w + 2
        let y = r.top - 4
        if (placement === 'beside-parent') {
          const box = parent?.getBoundingClientRect() ?? r
          if (box.right + GAP + w <= vw - MARGIN) x = box.right + GAP
          else if (box.left - GAP - w >= MARGIN) x = box.left - GAP - w
          else x = Math.max(box.right - w, Math.min(box.left, vw - w - MARGIN))
          y = box.top
        }
        el.style.left = `${clamp(x, MARGIN, vw - w - MARGIN)}px`
        el.style.top = `${clamp(y, MARGIN, vh - el.offsetHeight - MARGIN)}px`
        el.dataset.side = x < r.left ? 'left' : 'right'
      } else {
        const keepAbove = preferAbove && placement.startsWith('top') && a.getBoundingClientRect().top - GAP - MARGIN >= 80
        const result = await computePosition(a, el, {
          strategy: 'fixed',
          placement: placement === 'top-center' ? 'top' : placement,
          middleware: [
            offset(GAP),
            !keepAbove && flip({ padding: MARGIN, crossAxis: false, flipAlignment: false }),
            shift({ padding: MARGIN }),
            size({ padding: MARGIN, apply({ availableHeight, rects }) {
              if (!valid()) return
              // Cap at the larger side so async items can outgrow the shorter side and trigger flip.
              // Using the whole viewport here would change the overflow ranking during remeasurement.
              const other = available - rects.reference.height - 2 * GAP - availableHeight
              setRoom(el, keepAbove ? availableHeight : Math.max(availableHeight, other))
            } }),
          ],
        })
        if (!valid()) return
        const x = bounds ? clamp(result.x, bounds.left + 12, bounds.right - el.offsetWidth - 12) : result.x
        el.style.left = `${clamp(x, MARGIN, vw - el.offsetWidth - MARGIN)}px`
        el.style.top = `${clamp(result.y, MARGIN, vh - el.offsetHeight - MARGIN)}px`
        el.dataset.side = result.placement.startsWith('top') ? 'top' : 'bottom'
      }
      onPosition?.()
    }
    const stop = autoUpdate(parent ?? a, el, place)
    const target = initialFocus?.current ?? el.querySelector<HTMLElement>('input:enabled, button:enabled, [tabindex="0"]')
    target?.focus({ preventScroll: true })
    // A column-only resize can change the width watched by autoUpdate in the same delivery.
    let frame = 0
    const columnResize = column && new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(place)
    })
    if (column) columnResize?.observe(column)
    dialog?.addEventListener('animationend', place)
    return () => {
      revision++
      stop()
      columnResize?.disconnect()
      cancelAnimationFrame(frame)
      dialog?.removeEventListener('animationend', place)
      try { el.hidePopover() } catch { /* not shown */ }
    }
  }, [open, anchor, placement, preferAbove, matchWidth, initialFocus, onPosition])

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
