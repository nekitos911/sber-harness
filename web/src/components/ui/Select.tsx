import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { Popover, type Placement } from './Popover'
import { useActiveRow, useListNav } from './listNav'

export interface Option<T extends string = string> {
  value: T
  label: ReactNode
  /** Plain text for typeahead and the trigger when `label` is not a string. */
  text?: string
  hint?: ReactNode
  disabled?: boolean
  icon?: ReactNode
  tone?: 'access'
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
    const place = () => {
      const r = row.getBoundingClientRect()
      const menu = list.current!.getBoundingClientRect()
      const w = tip.offsetWidth, h = tip.offsetHeight
      let x = menu.right + 10
      const y = r.top + (r.height - h) / 2
      if (x + w > innerWidth - 8) x = menu.left - w - 10
      tip.style.visibility = r.bottom <= menu.top || r.top >= menu.bottom || x < 8 ? 'hidden' : 'visible'
      tip.style.left = `${Math.round(x)}px`
      tip.style.top = `${Math.round(Math.max(8, Math.min(y, innerHeight - h - 8)))}px`
    }
    // The parent popover positions itself after child layout effects.
    const frame = requestAnimationFrame(() => { tip.showPopover?.(); place() })
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      tip.hidePopover?.()
    }
  }, [list, index, children])
  return <div ref={ref} role="tooltip" popover="manual" className="tooltip select-option-tip">{children}</div>
}

/** Button + listbox popover: arrows, Home/End, typeahead, Enter/Space to pick, Esc to close. */
export function Select<T extends string>({ value, options, onChange, label, description, compactHints: compact, placeholder = 'Выберите…', size = 'md', mono, placement = 'bottom-start', className, disabled, busy, autoFocus, invalid, display, triggerIcon }: Props<T>) {
  const [open, setOpen] = useState(false)
  const [hintSource, setHintSource] = useState<'keyboard' | 'pointer' | 'touch' | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [inline, setInline] = useState(false)
  const compactHints = compact && !inline
  useLayoutEffect(() => {
    if (!open || !compact) return
    const measure = () => {
      const r = list.current?.getBoundingClientRect()
      if (r) setInline(Math.max(r.left, innerWidth - r.right) < 230)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [open, compact])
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

  useLayoutEffect(() => { if (open) nav.setActive(Math.max(0, current)) }, [open, current])
  useActiveRow(id, open ? nav.active : -1)

  const sel = options[current]
  const hint = hintSource && options[nav.active]?.hint
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`select-trigger select-${size} ${className ?? ''}`}
        data-mono={mono || undefined}
        data-tone={sel?.tone}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-tip={open ? undefined : description ?? label}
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
          aria-activedescendant={nav.active >= 0 ? `${id}-${nav.active}` : undefined}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Tab') { btn.current?.focus({ preventScroll: true }); setOpen(false); return }
            if (compactHints) setHintSource('keyboard')
            nav.onKeyDown(e)
          }}
        >
          {options.map((o, i) => (
            <div
              key={o.value}
              id={`${id}-${i}`}
              data-i={i}
              data-tip={compactHints && o.hint ? undefined : textOf(o)}
              data-tip-trunc
              role="option"
              aria-selected={o.value === value}
              aria-description={compactHints && typeof o.hint === 'string' ? o.hint : undefined}
              aria-disabled={o.disabled || undefined}
              className="option"
              data-value={o.value}
              data-tone={o.tone}
              data-active={i === nav.active || undefined}
              onPointerMove={(event) => {
                if (o.disabled || event.pointerType === 'touch') return
                if (nav.active !== i) nav.setActive(i)
                if (compactHints) setHintSource('pointer')
              }}
              onMouseDown={e => e.preventDefault()}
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
