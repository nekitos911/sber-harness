import { useEffect, useRef } from 'react'

/** Recheck a mounted list on entry and when the user returns to the app. A hidden tab does no polling. */
export function useVisibleRefresh(key: string | null, refresh: () => void) {
  const callback = useRef(refresh)
  useEffect(() => { callback.current = refresh })
  useEffect(() => {
    if (!key) return
    let lastAttempt = 0
    const check = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastAttempt < 5000) return
      lastAttempt = Date.now()
      callback.current()
    }
    check()
    const timer = window.setInterval(check, 60_000)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [key])
}
