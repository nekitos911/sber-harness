import { useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight } from 'lucide-react'
import { useStore } from '../../store'
import { Popover, type Placement } from './Popover'
import { useActiveRow, useListNav } from './listNav'

export interface MenuItem {
  label: string
  icon?: ReactNode
  hint?: string
  /** A tooltip on the row (e.g. why it is disabled). */
  tip?: string
  danger?: boolean
  disabled?: boolean
  actionKey?: string
  busy?: boolean
  /** A divider before this item. */
  divider?: boolean
  /** Submenu (opens to the right on hover, → or Enter). */
  children?: MenuItem[]
  onSelect?: () => void
}

/** Shift+F10 or the context-menu key on a focused row: open the menu a right click opens. */
export const isMenuKey = (e: { key: string; shiftKey: boolean }) => e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')

/** Controlled dropdown/context menu: arrows/typeahead/Enter, → opens a submenu, ← or Esc closes it. */
interface MenuProps {
  anchor: RefObject<HTMLElement | null>
  open: boolean
  onClose: () => void
  items: MenuItem[]
  label: string
  placement?: Placement
  fromEnd?: boolean
}

export function Menu({ open, items: entries, ...props }: MenuProps) {
  const jobs = useStore((s) => open ? s.jobs : null)
  if (!open) return null
  const pending = (item: MenuItem): MenuItem => {
    const job = item.actionKey && jobs?.find((j) => j.actionKey === item.actionKey)
    if (item.children) return { ...item, children: item.children.map(pending) }
    if (!job) return item
    return { ...item, disabled: true, busy: !job.error, hint: job.error ? 'Проверьте результат' : `${job.step || job.label}…` }
  }
  const items = jobs?.length ? entries.map(pending) : entries
  return <MenuLevel {...props} items={items} onDone={() => {
    props.anchor.current?.focus({ preventScroll: true })
    props.onClose()
  }} />
}

function MenuLevel({ anchor, items, label, placement = 'bottom-start', fromEnd, onClose, onDone }:
  Omit<MenuProps, 'open'> & { onDone: () => void }) {
  const list = useRef<HTMLDivElement>(null)
  const id = useId()
  const [sub, setSub] = useState<number | null>(null)
  const rows = useRef<(HTMLDivElement | null)[]>([])
  const pick = (i: number) => {
    const it = items[i]
    if (!it || it.disabled) return
    if (it.children) { setSub(i); return }
    onDone()
    it.onSelect?.()
  }
  const nav = useListNav(items.map((i) => i.label), (i) => !!items[i]?.disabled, pick,
    fromEnd ? items.findLastIndex(i => !i.disabled) : 0)
  useActiveRow(id, nav.active)
  const subAnchor = useMemo(() => ({ current: sub === null ? null : rows.current[sub] }), [sub])
  const closeSub = () => { setSub(null); list.current?.focus({ preventScroll: true }) }
  return (
    <Popover anchor={anchor} open onClose={onClose} placement={placement} role="presentation" initialFocus={list}>
      <div
        ref={list}
        id={id}
        className="menu-list"
        role="menu"
        aria-label={label}
        tabIndex={-1}
        aria-activedescendant={nav.active >= 0 ? `${id}-${nav.active}` : undefined}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Tab') { onDone(); return }
          if (e.key === 'ArrowLeft' && placement === 'right-start') { e.preventDefault(); onClose(); return }
          if (e.key === 'ArrowRight' && items[nav.active]?.children) { e.preventDefault(); setSub(nav.active); return }
          nav.onKeyDown(e)
        }}
      >
        {items.map((it, i) => (
          <div key={`${i}-${it.label}`} role="presentation">
            {it.divider && <div className="menu-divider" role="separator" />}
            <div
              ref={(el) => { rows.current[i] = el }}
              id={`${id}-${i}`}
              role="menuitem"
              aria-haspopup={it.children ? 'menu' : undefined}
              aria-expanded={it.children ? sub === i : undefined}
              aria-disabled={it.disabled || undefined}
              aria-busy={it.busy || undefined}
              className="option"
              data-danger={it.danger || undefined}
              data-tip={it.tip ?? it.label}
              data-tip-trunc={it.tip ? undefined : true}
              data-active={i === nav.active || undefined}
              onPointerMove={(e) => {
                if (e.pointerType === 'touch') return
                if (sub !== null && sub !== i) closeSub()
                if (it.disabled) return
                if (nav.active !== i) nav.setActive(i)
                if (it.children) setSub(i)
              }}
              onMouseDown={e => e.preventDefault()}
              onClick={() => pick(i)}
            >
              {it.icon}
              <span className="option-main"><span className="option-label">{it.label}</span></span>
              {it.hint && <span className="menu-hint">{it.hint}</span>}
              {it.children && <ChevronRight className="submenu-chev" aria-hidden />}
            </div>
          </div>
        ))}
      </div>
      {sub !== null && items[sub]?.children && (
        <MenuLevel key={sub} placement="right-start" anchor={subAnchor} items={items[sub].children!}
          label={items[sub].label} onClose={closeSub} onDone={onDone} />
      )}
    </Popover>
  )
}

/** Icon trigger with a dropdown menu. */
export function MenuButton({ label, icon, items, placement = 'bottom-start', up = false, align, className }: { label: string; icon: ReactNode; items: MenuItem[]; placement?: Placement; up?: boolean; align?: 'left' | 'right'; className?: string }) {
  const [open, setOpen] = useState(false)
  const [fromEnd, setFromEnd] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const place: Placement = align || up ? `${up ? 'top' : 'bottom'}-${align === 'right' ? 'end' : 'start'}` : placement
  return (
    <>
      <button ref={btn} type="button" className={`icon-btn ${className ?? ''}`} aria-haspopup="menu" aria-expanded={open} aria-label={label} data-tip={open ? undefined : label}
        onKeyDown={e => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
          e.preventDefault()
          e.stopPropagation()
          setFromEnd(e.key === 'ArrowUp')
          setOpen(true)
        }}
        onClick={(e) => { e.stopPropagation(); setFromEnd(false); setOpen(!open) }}>
        {icon}
      </button>
      <Menu fromEnd={fromEnd} anchor={btn} open={open} onClose={() => setOpen(false)} items={items} label={label} placement={place} />
    </>
  )
}

/** A right-click menu where the pointer is: a zero-size point anchors the same Menu. `at` null = closed. */
export function PointMenu({ at, onClose, items, label, dialog }: { at: { x: number; y: number } | null; onClose: () => void; items: MenuItem[]; label: string; dialog?: HTMLDialogElement | null }) {
  const [point, setPoint] = useState<HTMLSpanElement | null>(null)
  const anchor = useMemo(() => ({ current: point }), [point])
  if (!at) return null
  // Координаты мыши относятся к окну. Transform и content-visibility внутри чата смещают fixed-потомков.
  return createPortal(
    <>
      <span ref={setPoint} aria-hidden style={{ position: 'fixed', left: at.x, top: at.y, width: 0, height: 0 }} />
      {point && <Menu anchor={anchor} open onClose={onClose} items={items} label={label}
        placement={at.x > innerWidth / 2 ? 'bottom-end' : 'bottom-start'} />}
    </>,
    dialog ?? document.body,
  )
}
