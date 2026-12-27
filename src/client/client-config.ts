/**
 * The plugin row's client-facing knobs, fetched once per page.
 *
 * The client bundle ships statically and never sees the row config, so the
 * host republishes the client-relevant subset at {@link CLIENT_CONFIG_ROUTE}
 * (src/index.ts). Two effects read it — turn-fold's desktop switch and
 * keyboard-avoid's fallback tuning — so the request is memoized here rather
 * than fired once per reader.
 *
 * Defaults live in THIS file, not in the host: the route omits a knob the
 * row never set, so there is exactly one place each default is written and
 * no way for the two halves to drift apart on the value. The host's job is
 * only to validate and clamp what a user actually typed.
 *
 * Every read is total — a failed request, a non-JSON body, or a garbage
 * value all fall back to the defaults rather than throwing into an effect.
 */

import { parseLocalPlugins, type LocalPluginInfo } from '../client-data/plugin-bridge.ts'
import { parseCompatPolicyBundle, type CompatPolicyBundle } from '../compat-policy.ts'
import { isPlainObject } from '../plain-object.ts'

export const CLIENT_CONFIG_ROUTE = '/_dsh/mobile-nav/client-config'

/**
 * Tuning for the estimated-lift path in effects/keyboard-avoid.ts — the
 * fallback for a keyboard the browser cannot see at all. There is nothing to
 * measure on those devices, so these are estimates, and estimates about
 * hardware need a knob: IME toolbars, foldables, and PWA shells all sit at
 * different heights, and the person holding the phone is the only one who
 * can see whether the composer cleared the keys.
 */
export interface KeyboardTuning {
  liftRatio: number
  /** Ceiling on that estimate, so a tall viewport cannot strand the composer mid-screen. */
  liftMaxPx: number
  /** Extra clearance above a keyboard the browser DID react to (Android only). */
  safetyPadPx: number
}

/** Shipped tuning: the values measured on the one reported device (issue #1,
 * WeType ~315 CSS px on an 858px viewport) plus the Android IME under-report
 * pad. Changing these changes the default for every install — a per-device
 * fix belongs in that install's plugin row instead. */
export const KEYBOARD_DEFAULTS: KeyboardTuning = {
  liftRatio: 0.42,
  liftMaxPx: 400,
  safetyPadPx: 15,
}

export interface ClientConfig {
  turnFoldDesktop: boolean
  hideInactiveRemoteWorkspaces: boolean
  keyboard: KeyboardTuning
  localDshVersion?: string
  localPlugins?: readonly LocalPluginInfo[]
  compatPolicy?: CompatPolicyBundle
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function parseClientConfig(body: unknown): ClientConfig {
  const row: Record<string, unknown> = typeof body === 'object' && body !== null
    ? body as Record<string, unknown>
    : {}
  const rawDshVersion = typeof row['localDshVersion'] === 'string' ? row['localDshVersion'].trim() : ''
  const localDshVersion = rawDshVersion !== '' ? rawDshVersion : undefined
  const localPlugins = parseLocalPlugins(row['localPlugins'])
  const compatPolicy = row['compatPolicy'] !== undefined && isPlainObject(row['compatPolicy'])
    ? parseCompatPolicyBundle(row['compatPolicy'])
    : undefined
  return {
    turnFoldDesktop: row['turnFoldDesktop'] === true,
    hideInactiveRemoteWorkspaces: row['hideInactiveRemoteWorkspaces'] !== false,
    keyboard: {
      liftRatio: num(row['keyboardLiftRatio'], KEYBOARD_DEFAULTS.liftRatio),
      liftMaxPx: num(row['keyboardLiftMaxPx'], KEYBOARD_DEFAULTS.liftMaxPx),
      safetyPadPx: num(row['keyboardSafetyPadPx'], KEYBOARD_DEFAULTS.safetyPadPx),
    },
    ...(localDshVersion !== undefined ? { localDshVersion } : {}),
    ...(localPlugins !== undefined ? { localPlugins } : {}),
    ...(compatPolicy !== undefined ? { compatPolicy } : {}),
  }
}

export const CLIENT_CONFIG_CHANGED_EVENT = 'zr:client-config-changed'

let cached: Promise<ClientConfig> | undefined
let refreshing: Promise<ClientConfig | undefined> | undefined
let refreshEpoch = 0
let requestSeq = 0
let latestAppliedSeq = 0
let lastGood: ClientConfig | undefined

function fetchClientConfigRaw(): Promise<ClientConfig | undefined> {
  return fetch(CLIENT_CONFIG_ROUTE, { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() as Promise<unknown> : undefined))
    .then((body) => (body !== undefined ? parseClientConfig(body) : undefined))
    .catch(() => undefined)
}

/** The row config, fetched at most once per page load until invalidated. Never rejects. */
export function clientConfig(): Promise<ClientConfig> {
  if (cached === undefined) {
    const mySeq = ++requestSeq
    const epoch = refreshEpoch
    const pending = fetchClientConfigRaw().then((cfg) => {
      if (cfg !== undefined) {
        if (epoch === refreshEpoch && mySeq >= latestAppliedSeq) {
          latestAppliedSeq = mySeq
          lastGood = cfg
          return cfg
        }
        return lastGood ?? cfg
      }
      if (mySeq < latestAppliedSeq && lastGood !== undefined) {
        return lastGood
      }
      return parseClientConfig(undefined)
    })
    cached = pending
  }
  return cached
}

export function refreshClientConfig(): Promise<ClientConfig | undefined> {
  if (refreshing !== undefined) return refreshing
  const mySeq = ++requestSeq
  const epoch = refreshEpoch
  const next = fetchClientConfigRaw().then((cfg) => {
    if (cfg === undefined || epoch !== refreshEpoch || mySeq < latestAppliedSeq) {
      return undefined
    }
    latestAppliedSeq = mySeq
    lastGood = cfg
    cached = Promise.resolve(cfg)
    return cfg
  }).finally(() => {
    if (refreshing === next) refreshing = undefined
  })
  refreshing = next
  return next
}

export function notifyClientConfigChanged(): void {
  refreshEpoch += 1
  requestSeq += 1
  cached = undefined
  refreshing = undefined
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(CLIENT_CONFIG_CHANGED_EVENT))
  }
}
