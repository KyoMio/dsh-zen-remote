import { useCallback, useEffect, useRef } from 'react'

export interface VisibilityPollingOptions {
  enabled?: boolean | undefined
  immediate?: boolean | undefined
}

export interface VisibilityClockOptions {
  enabled?: boolean | undefined
}

export function isDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true
  const state = document.visibilityState
  if (typeof state !== 'string') return true
  return state !== 'hidden'
}

function startInterval(callback: () => void, intervalMs: number): () => void {
  if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
    const win = window
    const id = win.setInterval(callback, intervalMs)
    return () => {
      if (typeof win.clearInterval === 'function') {
        win.clearInterval(id)
      } else {
        clearInterval(id)
      }
    }
  }
  const id = setInterval(callback, intervalMs)
  return () => {
    clearInterval(id)
  }
}

export function useSingleFlight<TArgs extends unknown[]>(
  fn: (...args: TArgs) => Promise<void> | void,
): (...args: TArgs) => Promise<void> {
  const fnRef = useRef(fn)
  fnRef.current = fn
  const inFlightRef = useRef<Promise<void> | null>(null)

  return useCallback((...args: TArgs): Promise<void> => {
    if (inFlightRef.current !== null) return inFlightRef.current
    let result: Promise<void> | void
    try {
      result = fnRef.current(...args)
    } catch {
      return Promise.resolve()
    }
    if (result === undefined || typeof (result as PromiseLike<void>).then !== 'function') {
      return Promise.resolve()
    }
    const pending = Promise.resolve(result).then(
      () => {
        if (inFlightRef.current === pending) inFlightRef.current = null
      },
      () => {
        if (inFlightRef.current === pending) inFlightRef.current = null
      },
    )
    inFlightRef.current = pending
    return pending
  }, [])
}

export function useVisibilityPolling(
  task: () => Promise<void> | void,
  intervalMs: number,
  options?: VisibilityPollingOptions | undefined,
): void {
  const enabled = options?.enabled ?? true
  const immediate = options?.immediate ?? true
  const taskRef = useRef(task)
  taskRef.current = task
  const inFlightRef = useRef<Promise<void> | null>(null)

  useEffect(() => {
    if (!enabled || intervalMs <= 0) return

    let disposed = false
    let clearActiveTimer: (() => void) | undefined
    let wasHidden = !isDocumentVisible()

    const runOnce = (): void => {
      if (disposed || !isDocumentVisible()) return
      if (inFlightRef.current !== null) return
      let result: Promise<void> | void
      try {
        result = taskRef.current()
      } catch {
        return
      }
      if (result === undefined || typeof (result as PromiseLike<void>).then !== 'function') {
        return
      }
      const pending = Promise.resolve(result).then(
        () => {
          if (inFlightRef.current === pending) inFlightRef.current = null
        },
        () => {
          if (inFlightRef.current === pending) inFlightRef.current = null
        },
      )
      inFlightRef.current = pending
    }

    const stopTimer = (): void => {
      if (clearActiveTimer !== undefined) {
        const stop = clearActiveTimer
        clearActiveTimer = undefined
        stop()
      }
    }

    const startTimer = (): void => {
      if (disposed || clearActiveTimer !== undefined || !isDocumentVisible()) return
      clearActiveTimer = startInterval(() => {
        runOnce()
      }, intervalMs)
    }

    if (!wasHidden) {
      if (immediate) runOnce()
      startTimer()
    }

    const onVisibilityChange = (): void => {
      if (disposed) return
      if (!isDocumentVisible()) {
        wasHidden = true
        stopTimer()
        return
      }
      const shouldCatchUp = wasHidden || clearActiveTimer === undefined
      wasHidden = false
      if (shouldCatchUp) runOnce()
      startTimer()
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      disposed = true
      stopTimer()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [enabled, intervalMs, immediate])
}

export function useVisibilityClock(
  onTick: (now: number) => void,
  intervalMs: number,
  options?: VisibilityClockOptions | undefined,
): void {
  const enabled = options?.enabled ?? true
  const onTickRef = useRef(onTick)
  onTickRef.current = onTick

  useEffect(() => {
    if (!enabled || intervalMs <= 0) return

    let disposed = false
    let clearActiveTimer: (() => void) | undefined
    let wasHidden = !isDocumentVisible()

    const stopTimer = (): void => {
      if (clearActiveTimer !== undefined) {
        const stop = clearActiveTimer
        clearActiveTimer = undefined
        stop()
      }
    }

    const startTimer = (): void => {
      if (disposed || clearActiveTimer !== undefined || !isDocumentVisible()) return
      clearActiveTimer = startInterval(() => {
        if (disposed || !isDocumentVisible()) return
        onTickRef.current(Date.now())
      }, intervalMs)
    }

    if (!wasHidden) {
      startTimer()
    }

    const onVisibilityChange = (): void => {
      if (disposed) return
      if (!isDocumentVisible()) {
        wasHidden = true
        stopTimer()
        return
      }
      const shouldSync = wasHidden || clearActiveTimer === undefined
      wasHidden = false
      if (shouldSync) onTickRef.current(Date.now())
      startTimer()
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      disposed = true
      stopTimer()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [enabled, intervalMs])
}
