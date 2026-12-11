import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { Popover, type Placement } from './Popover'
import { useListNav } from './listNav'

export interface Option<T extends string = string> {
  value: T
  label: ReactNode
  /** Plain text for typeahead and the trigger when `label` is not a string. */
  text?: string
  hint?: ReactNode
  disabled?: boolean
  icon?: ReactNode
}

interface Props<T extends string> {
  value: T
  options: Option<T>[]
  onChange: (v: T) => void
  label: string // accessible name
  description?: string
  compactHints?: boolean
  placeholder?: string
  size?: 'sm' | 'md' | 'lg'
  mono?: boolean
  placement?: Placement
  className?: string
  disabled?: boolean
  busy?: boolean
  autoFocus?: boolean
  invalid?: boolean
  /** Shown in the trigger instead of the option label. */
  display?: ReactNode
  triggerIcon?: ReactNode
}

const textOf = (o: Option) => o.text ?? (typeof o.label === 'string' ? o.label : String(o.value))

function OptionHint({ list, index, children }: { list: RefObject<HTMLDivElement | null>; index: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const tip = ref.current
    const row = list.current?.querySelector<HTMLElement>(`[data-i="${index}"]`)
    if (!tip || !row) return
    tip.showPopover?.()
    const place = () => {
      const r = row.getBoundingClientRect()
      const menu = list.current!.getBoundingClientRect()
      const w = tip.offsetWidth, h = tip.offsetHeight
      let x = menu.right + 10, y = r.top + (r.height - h) / 2
      if (x + w > innerWidth - 8) x = menu.left - w - 10
      if (x < 8) {
        x = Math.max(8, Math.min(menu.left, innerWidth - w - 8))
        y = menu.top - h - 10 >= 8 ? menu.top - h - 10 : menu.bottom + 10
      }
      tip.style.left = `${Math.round(x)}px`
      tip.style.top = `${Math.round(Math.max(8, Math.min(y, innerHeight - h - 8)))}px`
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); tip.hidePopover?.() }
  }, [list, index, children])
  return <div ref={ref} role="tooltip" popover="manual" className="tooltip select-option-tip">{children}</div>
}

/** Button + listbox popover: arrows, Home/End, typeahead, Enter/Space to pick, Esc to close. */
export function Select<T extends string>({ value, options, onChange, label, description, compactHints, placeholder = 'Выберите…', size = 'md', mono, placement = 'bottom-start', className, disabled, busy, autoFocus, invalid, display, triggerIcon }: Props<T>) {
  const [open, setOpen] = useState(false)
  const [hintSource, setHintSource] = useState<'keyboard' | 'pointer' | 'touch' | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const hold = useRef(0)
  const held = useRef(false)
  useEffect(() => () => window.clearTimeout(hold.current), [open])
  const id = useId()
  const current = options.findIndex((o) => o.value === value)
  const pick = (i: number) => {
    const o = options[i]
    if (!o || o.disabled || disabled || busy) return
    setOpen(false)
    btn.current?.focus({ preventScroll: true })
    if (o.value !== value) onChange(o.value)
  }
  const nav = useListNav(options.map(textOf), (i) => !!options[i]?.disabled, pick, Math.max(0, current))

  useEffect(() => { if (open) nav.setActive(Math.max(0, current)) }, [open])
  useEffect(() => {
    if (!open) return
    list.current?.querySelector<HTMLElement>(`[data-i="${nav.active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [open, nav.active])

  const sel = options[current]
  const hint = hintSource && options[nav.active]?.hint
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`select-trigger select-${size} ${className ?? ''}`}
        data-mono={mono || undefined}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-tip={description ?? label}
        aria-describedby={description ? `${id}-description` : undefined}
        aria-label={label}
        aria-invalid={invalid || undefined}
        disabled={disabled || busy}
        aria-busy={busy || undefined}
        autoFocus={autoFocus}
        onClick={() => { setHintSource(null); setOpen(!open) }}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            setHintSource('keyboard')
            setOpen(true)
          }
        }}
      >
        {triggerIcon ?? <>{sel?.icon}
        <span className="select-value" data-placeholder={!sel || undefined}>{display ?? (sel ? sel.label : placeholder)}</span>
        <ChevronDown className="select-chev" aria-hidden /></>}
      </button>
      {description && <span className="sr-only" id={`${id}-description`}>{description}</span>}
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement={placement} matchWidth role="presentation" initialFocus={list}>
        <div
          ref={list}
          id={id}
          role="listbox"
          aria-label={label}
          tabIndex={-1}
          className={compactHints ? 'listbox listbox-compact-hints' : 'listbox'}
          onPointerLeave={() => { if (compactHints && hintSource === 'pointer') setHintSource(null) }}
          aria-activedescendant={`${id}-${nav.active}`}
          onKeyDown={(e) => {
            if (e.key === 'Tab') { setOpen(false); return }
            if (compactHints) setHintSource('keyboard')
            if (e.key === ' ') { e.preventDefault(); pick(nav.active); return }
            nav.onKeyDown(e)
          }}
        >
          {options.map((o, i) => (
            <div
              key={o.value}
              id={`${id}-${i}`}
              data-i={i}
              role="option"
              aria-selected={o.value === value}
              aria-description={compactHints && typeof o.hint === 'string' ? o.hint : undefined}
              aria-disabled={o.disabled || undefined}
              className="option"
              data-active={i === nav.active || undefined}
              onPointerMove={(event) => {
                if (o.disabled || event.pointerType === 'touch') return
                if (nav.active !== i) nav.setActive(i)
                if (compactHints) setHintSource('pointer')
              }}
              onPointerDown={(event) => {
                held.current = false
                window.clearTimeout(hold.current)
                if (compactHints && o.hint && event.pointerType === 'touch') {
                  hold.current = window.setTimeout(() => { held.current = true; nav.setActive(i); setHintSource('touch') }, 450)
                }
              }}
              onPointerUp={() => window.clearTimeout(hold.current)}
              onPointerCancel={() => window.clearTimeout(hold.current)}
              onClick={() => { if (!held.current) pick(i); held.current = false }}
            >
              {o.icon}
              <span className="option-main">
                <span className="option-label" data-mono={mono || undefined}>{o.label}</span>
                {!compactHints && o.hint && <span className="option-hint">{o.hint}</span>}
              </span>
              {o.value === value && <Check className="option-check" aria-hidden />}
            </div>
          ))}
          {!options.length && <div className="option-empty">Нет вариантов</div>}
        </div>
        {open && compactHints && hint && <OptionHint list={list} index={nav.active}>{hint}</OptionHint>}
      </Popover>
    </>
  )
}
