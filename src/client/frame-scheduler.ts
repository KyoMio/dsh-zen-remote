/**
 * Coalesce bursts of work onto one animation frame.
 *
 * Extracted from the identical requestAnimationFrame wrappers in
 * MobileNavToggle and MobileSessionHeader so both keep the same timing:
 * at most one callback per frame, cancelled on disconnect, and a synchronous
 * fallback when requestAnimationFrame is unavailable. Intentionally NOT wired
 * through dom-observer-bus — that bus adds shared-observer filtering and can
 * collapse pending work when the tab is hidden.
 */
export function createFrameScheduler(run: () => void): {
  schedule: () => void
  cancel: () => void
} {
  let rafId: number | null = null
  const cancel = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
  }
  const schedule = (): void => {
    if (typeof requestAnimationFrame !== 'function') {
      run()
      return
    }
    if (rafId !== null) return
    rafId = requestAnimationFrame(() => {
      rafId = null
      run()
    })
  }
  return { schedule, cancel }
}
