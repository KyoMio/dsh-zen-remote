/**
 * Shared timer, upward-only backoff, and single-settlement attempt metric
 * primitives so independent behaviors cannot multiplex one timer slot, jitter
 * cannot drop below its retry floor, and attempt denominators cannot silently
 * miss terminal failure outcomes.
 */

interface TimerClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

interface TimerScheduleOptions {
  unref?: boolean
}

interface TimerSlot {
  schedule(delayMs: number, options?: TimerScheduleOptions): void
  scheduleIfIdle(delayMs: number, options?: TimerScheduleOptions): boolean
  cancel(): void
  isScheduled(): boolean
  dispose(): void
}

interface BackoffDelayOptions {
  minMs?: number
  jitter: 'upward' | 'none'
  maxJitterRatio?: number
  random?: () => number
}

interface AttemptMetricGuard<TOutcome> {
  emit(outcome: TOutcome): boolean
  hasSettled(): boolean
  reset(): void
}

const DEFAULT_CLOCK: TimerClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

const DEFAULT_MAX_JITTER_RATIO = 0.2

/**
 * Bind ONE callback to ONE dedicated timer slot at construction so two
 * unrelated behaviors cannot share or overwrite the same timer handle.
 */
export function createTimerSlot(onFire: () => void, clock: TimerClock = DEFAULT_CLOCK): TimerSlot {
  let handle: unknown = null
  let disposed = false

  const cancel = (): void => {
    if (handle === null) return
    const current = handle
    handle = null
    clock.clearTimeout(current)
  }

  const schedule = (delayMs: number, options?: TimerScheduleOptions): void => {
    if (disposed) return
    cancel()
    const safeDelay = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0
      ? delayMs
      : 0
    const next = clock.setTimeout(() => {
      if (handle !== next) return
      handle = null
      if (disposed) return
      onFire()
    }, safeDelay)
    handle = next
    if (options?.unref === true) {
      ;(next as { unref?: () => void } | undefined)?.unref?.()
    }
  }

  const scheduleIfIdle = (delayMs: number, options?: TimerScheduleOptions): boolean => {
    if (disposed || handle !== null) return false
    schedule(delayMs, options)
    return true
  }

  const dispose = (): void => {
    disposed = true
    cancel()
  }

  return {
    schedule,
    scheduleIfIdle,
    cancel,
    isScheduled: () => handle !== null,
    dispose,
  }
}

/**
 * Compute a stepped backoff delay whose optional jitter is strictly upward
 * (`delay >= base` and `delay >= minMs`), guaranteeing retry floors are never
 * undercut even if an injected RNG produces out-of-range values.
 */
export function computeBackoffDelay(
  steps: readonly number[],
  streak: number,
  options: BackoffDelayOptions,
): number {
  const safeMin = typeof options.minMs === 'number' && Number.isFinite(options.minMs) && options.minMs > 0
    ? options.minMs
    : 0
  if (steps.length === 0) return safeMin
  const rawIdx = typeof streak === 'number' && Number.isFinite(streak) ? Math.floor(streak) - 1 : 0
  const idx = Math.max(0, Math.min(rawIdx, steps.length - 1))
  const rawStep = steps[idx]
  const safeStep = typeof rawStep === 'number' && Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 0
  const base = Math.max(safeStep, safeMin)
  if (options.jitter !== 'upward') return base
  const ratio = typeof options.maxJitterRatio === 'number' && Number.isFinite(options.maxJitterRatio) && options.maxJitterRatio >= 0
    ? options.maxJitterRatio
    : DEFAULT_MAX_JITTER_RATIO
  const rawRand = (options.random ?? Math.random)()
  const unit = typeof rawRand === 'number' && Number.isFinite(rawRand)
    ? Math.min(1, Math.max(0, rawRand))
    : 0
  const jittered = Math.round(base * (1 + unit * ratio))
  return Math.max(base, jittered)
}

/**
 * Single-settlement outcome guard for attempt telemetry: guarantees an attempt
 * emits at most one outcome (`connected` or `failed`), survives throwing
 * callbacks without double-emitting, and supports explicit `reset()` between
 * sequential attempts.
 */
export function createAttemptMetricGuard<TOutcome>(
  emitOutcome: (outcome: TOutcome) => void,
): AttemptMetricGuard<TOutcome> {
  let settled = false
  return {
    emit(outcome: TOutcome): boolean {
      if (settled) return false
      settled = true
      try {
        emitOutcome(outcome)
      } catch {
      }
      return true
    },
    hasSettled: () => settled,
    reset(): void {
      settled = false
    },
  }
}
