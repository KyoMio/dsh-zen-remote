import { RelayError } from '../relay-client.js'
import { isPlainObject } from '../plain-object.js'
import { messageOf } from './protocol.js'
import type { InterceptHandle, SelfCheckResult } from './protocol.js'

export interface SelfCheckOptions {
  timeoutMs?: number
  /** The owner Peer the probe opens as. DSH 0.2.1-alpha.3 removed
   * `gateway.operatorPeer()` and requires a live Peer on every stream; see
   * owner-peer.ts. Undefined falls back to `operatorPeer()` where it still
   * exists (≤ alpha.2), else to no Peer. */
  getPeer?: () => unknown
}

export const probePayloads = new WeakMap<object, { entered: boolean }>()

/**
 * The startup behavior self-check (spike §4.1 check 4): open the one stream
 * the shape check cannot prove — that the wrap is actually REACHED — through
 * `wireStream.open('workspace/follow', …)` and demand a `baseline` first
 * frame whose `value.items` is an array (the real workspace baseline's
 * shape). The probe payload is marked in {@link probePayloads} before the
 * call and the wrapper flags that exact object, so the verdict covers both
 * faults at once: frames that are not a workspace feed, and a wire adapter
 * that routes around the wrapper. The real gateway's `openWireStream` is
 * `async` (RT dsh-api-gateway), so the adapter's `open()` returns a PROMISE
 * of the stream — the await sits inside the same timeout race as the
 * first-frame wait, so an upstream that never settles fails the check
 * instead of hanging startup.
 */
export async function behaviorSelfCheck(raw: object, options?: SelfCheckOptions): Promise<SelfCheckResult> {
  const gateway = raw as Record<string, unknown>
  const wireStream = gateway.wireStream
  const open = isPlainObject(wireStream) ? wireStream.open : undefined
  if (typeof open !== 'function') return { ok: false, reason: 'wireStream.open disappeared before the self-check' }
  const legacyOperatorPeer = typeof gateway.operatorPeer === 'function' ? gateway.operatorPeer : undefined
  let peer: unknown
  try {
    peer = options?.getPeer?.()
  } catch (error) {
    return { ok: false, reason: `the self-check could not obtain an owner Peer: ${messageOf(error)}` }
  }
  if (peer === undefined && legacyOperatorPeer !== undefined) peer = legacyOperatorPeer.call(raw)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5_000)
  let iterator: AsyncIterator<unknown> | undefined
  const payload: Record<string, unknown> = { args: {} }
  const entered = { entered: false }
  probePayloads.set(payload, entered)
  try {
    const timeout = new Promise<never>((_, reject) => {
      const onAbort = (): void => reject(new RelayError('aborted', 'the self-check exceeded its timeout'))
      if (controller.signal.aborted) onAbort()
      else controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    const opened = await Promise.race([
      Promise.resolve(
        (open as (...openArgs: unknown[]) => unknown).call(
          wireStream,
          'workspace/follow',
          payload,
          undefined,
          peer,
          controller.signal,
        ),
      ),
      timeout,
    ])
    iterator = (opened as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    const first = await Promise.race([iterator.next(), timeout])
    await iterator.return?.(undefined)
    if (first.done === true) return { ok: false, reason: 'the self-check stream ended without a frame' }
    const frame = first.value
    if (!isPlainObject(frame) || frame.type !== 'baseline') {
      return { ok: false, reason: `the self-check's first frame type is ${typeof frame === 'object' && frame !== null ? String((frame as Record<string, unknown>).type) : typeof frame}, expected "baseline"` }
    }
    const value = isPlainObject(frame) ? frame.value : undefined
    if (!isPlainObject(value) || !Array.isArray(value.items)) {
      return { ok: false, reason: 'the self-check baseline frame carries no value.items array' }
    }
    if (!entered.entered) return { ok: false, reason: 'the self-check stream bypassed the wrapper' }
    return { ok: true }
  } catch (error) {
    void Promise.resolve(iterator?.return?.(undefined)).catch(() => {})
    return { ok: false, reason: `the self-check stream failed: ${messageOf(error)}` }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export interface RunSelfCheckOptions {
  handle: Pick<InterceptHandle, 'noteSelfCheck' | 'uninstall' | 'diagnostics'>
  retryDelayMs?: number
  log?: (format: string, ...args: unknown[]) => void
  info?: (format: string, ...args: unknown[]) => void
  getPeer?: () => unknown
}

/**
 * Run the behavior self-check with the wiring's failure policy: ONE retry
 * after a pause (a transiently unready upstream must not cost the whole
 * interception), and only a second failure uninstalls and records. Each
 * attempt is judged on its own — the probe payload is recognized inside the
 * wrapper by identity, so streams the UI opens during the check change
 * nothing. The plugin may be disposed while a check is in flight (a row
 * reload during startup), so the handle's installed state is re-read before
 * the retry and after every attempt: an uninstalled check exits silently —
 * no further probe, no verdict, no "interception removed" warning (that
 * removal was not ours to announce, and a post-uninstall probe would run
 * against the unwrapped gateway and fail spuriously).
 */
export async function runSelfCheck(raw: object, options: RunSelfCheckOptions): Promise<SelfCheckResult> {
  const { handle, log } = options
  const retryDelayMs = options.retryDelayMs ?? 3_000
  const stillInstalled = (): boolean => handle.diagnostics().installed
  let result = await behaviorSelfCheck(raw, { getPeer: options.getPeer })
  if (!result.ok && stillInstalled()) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, retryDelayMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    if (stillInstalled()) result = await behaviorSelfCheck(raw, { getPeer: options.getPeer })
  }
  if (!stillInstalled()) return result
  handle.noteSelfCheck(result)
  if (result.ok) {
    options.info?.('client intercept self-check passed; interception active')
    return result
  }
  handle.uninstall()
  log?.('client intercept self-check failed (%s), interception removed', result.reason)
  return result
}
