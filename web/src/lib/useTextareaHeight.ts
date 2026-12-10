import { useLayoutEffect, type RefObject } from 'react'

export function useTextareaHeight(ref: RefObject<HTMLTextAreaElement | null>, value: string, maxHeight: number, active = true) {
  useLayoutEffect(() => {
    const input = ref.current
    if (!active || !input) return
    const resize = () => {
      const styles = getComputedStyle(input)
      const border = parseFloat(styles.borderTopWidth) + parseFloat(styles.borderBottomWidth)
      input.style.height = 'auto'
      const height = input.scrollHeight + border
      input.style.height = Math.min(height, maxHeight) + 'px'
      input.style.overflowY = height > maxHeight ? 'auto' : 'hidden'
    }
    resize()
    const container = input.parentElement ?? input
    let width = container.clientWidth
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (width === container.clientWidth) return
      width = container.clientWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(resize)
    })
    observer.observe(container)
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [ref, value, maxHeight, active])
}
