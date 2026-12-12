export const chatWidths = { comfortable: 'Комфортная', wide: 'Широкая', full: 'Полная' }
export type ChatWidth = keyof typeof chatWidths
export type ChatAppearance = { size: number; width: ChatWidth }
export const defaultAppearance: ChatAppearance = { size: 13, width: 'comfortable' }
export const minSize = 11
export const maxSize = 26

export function readAppearance(raw: string | null): ChatAppearance {
  if (!raw) return defaultAppearance
  try {
    const { size, width } = JSON.parse(raw)
    return {
      size: Number.isInteger(size) && size >= minSize && size <= maxSize ? size : defaultAppearance.size,
      width: typeof width === 'string' && Object.hasOwn(chatWidths, width) ? width as ChatWidth : defaultAppearance.width,
    }
  } catch { return defaultAppearance }
}

export function textSize(size: number, step: number) {
  return step === 0 ? defaultAppearance.size : Math.min(maxSize, Math.max(minSize, size + step))
}

type Modifiers = Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'defaultPrevented'>
function chatModifier(e: Modifiers, mac: boolean) {
  return !e.defaultPrevented && !e.altKey && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)
}

export function chatZoomWheel(e: Modifiers & Pick<WheelEvent, 'deltaY' | 'cancelable'>, mac: boolean) {
  if (!chatModifier(e, mac) || e.shiftKey || !e.deltaY || !e.cancelable) return null
  return e.deltaY < 0 ? 1 : -1
}

export function chatZoomKey(e: Modifiers & Pick<KeyboardEvent, 'code' | 'key' | 'isComposing'>, mac: boolean) {
  if (!chatModifier(e, mac) || e.isComposing) return null
  if (e.key === '+') return 1
  if (e.shiftKey) return null
  if (e.key === '=' || e.code === 'Equal' || e.code === 'NumpadAdd') return 1
  if (e.key === '-' || e.code === 'Minus' || e.code === 'NumpadSubtract') return -1
  if (e.key === '0' || e.code === 'Digit0' || e.code === 'Numpad0') return 0
  return null
}
