import { useCallback, useEffect, useRef } from 'react'

interface VisibilityPollingOptions {
  enabled?: boolean
  immediate?: boolean
  scope?: string
}

export function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

// A null period keeps the foreground refresh without a recurring timer.
function useVisibleInterval(
  tick: () => void,
  intervalMs: number | null,
  enabled: boolean,
  onHide?: () => void,
): void {
  useEffect(() => {
    if (!enabled) return
    const timers = typeof window !== 'undefined' && typeof window.setInterval === 'function' && typeof window.clearInterval === 'function'
      ? window
      : globalThis
    let timer: ReturnType<typeof timers.setInterval> | undefined
    let visible = isDocumentVisible()
    const start = (): void => {
      if (intervalMs !== null && intervalMs > 0) timer = timers.setInterval(tick, intervalMs)
    }
    const stop = (): void => {
      if (timer !== undefined) {
        timers.clearInterval(timer)
        timer = undefined
      }
    }
    const onVisibilityChange = (): void => {
      const nextVisible = isDocumentVisible()
      if (visible === nextVisible) return
      visible = nextVisible
      if (visible) {
        tick()
        start()
      } else {
        stop()
        onHide?.()
      }
    }
    if (visible) start()
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibilityChange)
    return () => {
      stop()
      if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibilityChange)
    }
  }, [enabled, tick, intervalMs, onHide])
}

export function useVisibilityPolling(
  task: (options: { signal: AbortSignal }) => Promise<void> | void,
  intervalMs: number | null,
  { enabled = true, immediate = true, scope }: VisibilityPollingOptions = {},
): () => void {
  const taskRef = useRef(task)
  taskRef.current = task
  const pending = useRef<AbortController | null>(null)
  const cancel = useCallback(() => {
    pending.current?.abort()
    pending.current = null
  }, [])
  const run = useCallback(() => {
    if (!enabled || !isDocumentVisible() || pending.current !== null) return
    const controller = new AbortController()
    pending.current = controller
    // A stalled request must not prevent later polls or foreground refreshes.
    const timeout = setTimeout(() => {
      controller.abort(new DOMException('Status request timed out', 'TimeoutError'))
    }, 30_000)
    const finish = (): void => {
      clearTimeout(timeout)
      controller.signal.removeEventListener('abort', finish)
      if (pending.current === controller) pending.current = null
    }
    controller.signal.addEventListener('abort', finish, { once: true })
    try {
      const result = taskRef.current({ signal: controller.signal })
      if (result) void result.then(finish, finish)
      else finish()
    } catch {
      finish()
    }
  }, [enabled, cancel])

  useEffect(() => {
    if (immediate) run()
    return cancel
  }, [run, cancel, immediate, scope])
  useVisibleInterval(run, intervalMs, enabled, cancel)
  return run
}

export function useVisibilityClock(
  onTick: (now: number) => void,
  intervalMs: number,
  { enabled = true }: { enabled?: boolean } = {},
): void {
  const onTickRef = useRef(onTick)
  onTickRef.current = onTick
  const tick = useCallback(() => {
    if (isDocumentVisible()) onTickRef.current(Date.now())
  }, [])
  useVisibleInterval(tick, intervalMs, enabled)
}
