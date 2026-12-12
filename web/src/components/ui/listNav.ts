import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'

/**
 * Keyboard model shared by listbox, menu and combobox lists: arrows/Home/End move over enabled items,
 * Enter picks, and typing a few letters jumps to the next item whose text starts with them (typeahead).
 */
export function useListNav(texts: string[], disabled: (i: number) => boolean, onPick: (i: number) => void, start = 0) {
  const [{ index, pointer }, setPosition] = useState({ index: start, pointer: false })
  const setActive = useCallback((i: number) => {
    setPosition(prev => prev.index === i && !prev.pointer ? prev : { index: i, pointer: false })
  }, [])
  const enabled = (i: number) => i >= 0 && i < texts.length && !disabled(i)
  // Results may shrink or become busy without another keypress.
  const active = enabled(index) ? index : start < 0 ? -1 : texts.findIndex((_, i) => !disabled(i))
  // A partially visible row must stay under the pointer. Arrow keys still start from that row.
  const hover = (i: number) => {
    if (enabled(i) && (!pointer || index !== i)) setPosition({ index: i, pointer: true })
  }
  const typed = useRef({ text: '', at: 0 })

  const step = (from: number, dir: 1 | -1) => {
    const n = texts.length
    const origin = from < 0 && dir < 0 ? 0 : from
    for (let k = 1; k <= n; k++) {
      const i = (origin + dir * k + n) % n
      if (!disabled(i)) return i
    }
    return -1
  }

  const onKeyDown = (e: KeyboardEvent, opts: { typeahead?: boolean } = {}) => {
    const n = texts.length
    if (!n || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing || e.keyCode === 229) return
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); setActive(step(active, 1)); return
      case 'ArrowUp': e.preventDefault(); setActive(step(active, -1)); return
      case 'Home': if (opts.typeahead === false) return; e.preventDefault(); setActive(step(-1, 1)); return
      case 'End': if (opts.typeahead === false) return; e.preventDefault(); setActive(step(0, -1)); return
      case ' ':
        if (opts.typeahead === false) return
        e.preventDefault()
        if (active >= 0) onPick(active)
        return
      case 'Enter':
        e.preventDefault()
        if (active >= 0) onPick(active)
        return
    }
    if (opts.typeahead !== false && e.key.length === 1) {
      e.preventDefault()
      const now = Date.now()
      const key = e.key.toLowerCase()
      const t = now - typed.current.at < 600 && typed.current.text !== key ? typed.current.text + key : key
      typed.current = { text: t, at: now }
      for (let k = t.length > 1 ? 0 : 1; k <= n; k++) {
        const i = (active + k + n) % n
        if (!disabled(i) && texts[i].toLowerCase().startsWith(t)) { setActive(i); break }
      }
    }
  }

  return { active, setActive, hover, revealIndex: pointer ? -1 : active, onKeyDown }
}

export function useActiveRow(id: string, active: number) {
  useLayoutEffect(() => {
    if (active < 0) return
    const row = document.getElementById(`${id}-${active}`)
    const list = document.getElementById(id)
    if (!row || !list) return
    const reveal = () => row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    reveal()
    // Inline descriptions and a shrinking viewport can change the visible rows after opening.
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    observer.observe(row)
    return () => observer.disconnect()
  }, [id, active])
}
