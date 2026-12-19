/**
 * Auto-reload of the plugin row when a "needs restart" config field changes
 * (T17). Every Config field is volatile (src/config.ts — DSH's settings
 * service only surfaces volatile fields), so "this value only takes effect
 * after the row re-runs apply()" can no longer ride the volatility flag.
 * Instead the host half re-resolves the effective config and compares a
 * fingerprint over exactly the restart-required fields; a changed fingerprint
 * reloads the row via cordis, which re-runs `apply()` and with it the gateway
 * child and the push half. The comparison runs on two triggers (T17b): the
 * loader's `loader/volatile-update` event (a settings save that only moves
 * volatile fields commits without a restart and announces itself — the
 * immediate path) and a 2s poll (the fallback for lan-gate.config.json and
 * environment changes, which no loader event ever covers).
 *
 * Pure logic — no imports beyond src/restart-fields.ts and src/config.ts
 * types, and timers only through injectable functions
 * (test/restart-watcher.test.cjs drives every tick from a fake clock, same
 * shape as startSweeper in src/activity.ts).
 */

import type { ZenRemoteConfig } from './config.js'
import { RESTART_FIELDS } from './restart-fields.js'

export { RESTART_FIELDS } from './restart-fields.js'
export type { RestartField } from './restart-fields.js'

/**
 * The restart fingerprint of one resolved config: the restart-required
 * fields' values, JSON-stringified under a stable (sorted) key order, so a
 * deep-equal config always yields the same string regardless of key order or
 * the values of every other field. Takes a loose record (the resolved values
 * type satisfies it structurally) because tests feed partial objects; a
 * missing field and an undefined one are the same "not set".
 *
 * `extra` carries facts outside that value table which still require a
 * reload — KMN-39: the same subject string sourced from the row versus the
 * built-in default flips the gateway child's explicit flag, so the boolean
 * must move the fingerprint even though `vapidSubject` does not. Extra keys
 * join the same sorted key order; a name collision replaces the field.
 */
export function restartKey(
  values: { [K in keyof ZenRemoteConfig]?: unknown },
  extra?: Record<string, unknown>,
): string {
  const picked: Record<string, unknown> = {}
  for (const field of RESTART_FIELDS) picked[field] = values[field]
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) picked[key] = value
  }
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(picked).sort()) sorted[key] = picked[key]
  return JSON.stringify(sorted)
}

/** Duck-typed timer halves, exactly like src/activity.ts's sweeper: Node's
 * setInterval/clearInterval at runtime, fakes in tests. */
type StartInterval = (callback: () => void, ms: number) => unknown
type ClearInterval = (handle: unknown) => void

export interface RestartWatcherOptions {
  /** Resolve the CURRENT effective config values; called once immediately
   * (the baseline) and once per trigger. A throw is swallowed and retried on
   * the next trigger — the watcher must survive a transient resolution
   * failure. */
  getValues: () => ZenRemoteConfig
  /** Extra fingerprint facts read alongside `getValues` on every trigger.
   * Use this for a derived/source flag whose behavior change leaves every
   * watched value identical (KMN-39: `vapidSubjectExplicit`). A throw is
   * swallowed with a throwing `getValues` and retried on the next trigger. */
  getExtra?: () => Record<string, unknown>
  /** Called at most once, when the fingerprint diverges from the baseline.
   * After the call the watcher is done: it clears its own timer, so a slow
   * or failing reload can never trigger a second one (the reload itself
   * re-runs apply(), which starts a fresh watcher). */
  onChange: () => void
  intervalMs?: number
  setIntervalImpl?: StartInterval
  clearIntervalImpl?: ClearInterval
}

export interface RestartWatcher {
  stop(): void
  checkNow(): void
}

/**
 * Watch the restart-required fields and call `onChange` (once) when their
 * resolved values diverge from the values {@link startRestartWatcher} was
 * started with. Two triggers share the one fire-at-most-once guard: the
 * returned `checkNow()` (the loader's `loader/volatile-update` event — a
 * volatile-only settings save commits without a restart and announces itself
 * on the row context, so the fingerprint is re-checked immediately instead
 * of at the next tick, T17b) and the 2s poll, which remains the safety net
 * for the layers no loader event ever covers — `lan-gate.config.json` and
 * `LAN_GATE_*` / `DSH_PUSH_*` environment changes are picked up by the same
 * comparison (getValues re-resolves every layer), which is the desired
 * behavior: those layers below the row are just as invisible to a live read
 * as a restart-required row field. `stop` is the disposer (the host half
 * hands it to ctx.effect); the underlying timer is unref()ed so the poll
 * alone never keeps the DSH process alive.
 */
export function startRestartWatcher(options: RestartWatcherOptions): RestartWatcher {
  const { getValues, getExtra, onChange, intervalMs = 2_000 } = options
  const setIntervalImpl: StartInterval = options.setIntervalImpl ?? ((callback, ms) => setInterval(callback, ms))
  const clearIntervalImpl: ClearInterval =
    options.clearIntervalImpl ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>))
  const fingerprint = (): string => restartKey(getValues(), getExtra === undefined ? undefined : getExtra())
  // A failing BASELINE read must not kill the watcher (apply() would fail to
  // load the row): undefined means "not primed yet" — the first successful
  // trigger primes it without firing.
  let lastKey: string | undefined
  try {
    lastKey = fingerprint()
  } catch {
    lastKey = undefined
  }
  let stopped = false
  let handle: unknown
  const stop = () => {
    if (stopped) return
    stopped = true
    clearIntervalImpl(handle)
  }
  // One body for both triggers: an event dispatch and a poll tick are the
  // same comparison, and `stopped` makes either path fire exactly once.
  const checkNow = () => {
    if (stopped) return
    let key: string
    try {
      key = fingerprint()
    } catch {
      return
    }
    if (lastKey === undefined) {
      lastKey = key
      return
    }
    if (key === lastKey) return
    // Fire exactly once: stop before invoking, so the callback (the row
    // reload) can neither re-trigger nor race a second tick.
    stop()
    onChange()
  }
  handle = setIntervalImpl(checkNow, intervalMs)
  if (typeof handle === 'object' && handle !== null && typeof (handle as { unref?: unknown }).unref === 'function') {
    ;(handle as { unref: () => void }).unref()
  }
  return { stop, checkNow }
}
