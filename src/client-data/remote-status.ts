/**
 * Remote-session status data for the browser half (T34): the poll store
 * behind the two sub-client parts — the title-row connection icon and the
 * composer's readonly banner. Built as a mirror of shares.ts (T33b):
 * browser-import-free so the desktop-gate test and check scripts drive it
 * with a fake fetch.
 *
 * - `parseRemoteStatusBody(body, now)` maps the
 *   `GET /_dsh/zen-remote/client/remote-status` body
 *   (`{ state, versionMismatch, serverName, closed }`) into a tolerant view;
 *   since MS-6 the body's `servers` dict (per handshake serverId) parses
 *   alongside, and `resolveServerStatusView(view, sessionId)` picks the
 *   session's OWN server entry — strict on a parsed multi-server payload
 *   (`hasServersMap`), falling back to the top-level mirror (the FIRST pool
 *   entry) only for legacy bodies without a `servers` map;
 * - `describeRemoteStatus(view)` maps one view to the icon's three states —
 *   online (lit) / offline (grey; `revoked` / `unpaired` count as offline —
 *   the link is not serving either way) / mismatch (yellow, only ever while
 *   online) — plus the hover line;
 * - `bannerText(view, sessionId)` picks the composer banner copy for one
 *   session: the closed reason (idle / manual / client) outranks the offline
 *   line — a closed session stays closed even while the server is down;
 * - `createRemoteStatusStore(fetchImpl, visibility?, pollMs?)` is the
 *   subscription store both parts share. There is NO role gate here (unlike
 *   shares.ts): both roles register the parts, and the parts subscribe only
 *   while a VIRTUAL-id session is on screen — a host page (local sessions
 *   only) never opens a subscription, so nothing polls. A failed GET fails
 *   exactly its own round; the poll cadence is visibility-shaped like the
 *   shares store's;
 * - `subscribeIfVirtual(store, sessionId, listener)` is the subscribe face
 *   the parts hand `useSyncExternalStore`: the virtual-id gate lives HERE,
 *   so a local session mounts without ever opening a subscription;
 * - `getRemoteStatusStore()` is the page-wide singleton.
 */

import { createAsyncGenerationGate } from '../async-gate.ts'
import {
  derivePluginBridgeStatuses,
  parseLocalPlugins,
  type LocalPluginInfo,
  type PluginBridgeStatusView,
} from './plugin-bridge.ts'
import { fromVirtual, isVirtual } from '../virtual-id.ts'
import { isPlainObject } from '../plain-object.ts'
import {
  compatPolicyEquals,
  parseCompatPolicyBundle,
  type AdapterCompatWindowPolicy,
  type CompatPolicyBundle,
} from '../compat-policy.ts'
import { zh } from '../client/locales.ts'
import { parseRelayQuotaState, type RelayQuotaState } from '../peer/version-sync.ts'
import { beginQuotaSyncRequest, publishQuotaSyncPayload } from './quota-sync.ts'

export type { LocalPluginInfo }

export const REMOTE_STATUS_ROUTE = '/_dsh/zen-remote/client/remote-status'
export const NETWORK_HINT_ROUTE = '/_dsh/zen-remote/client/network-hint'

export const CLIENT_UNSHARE_ROUTE = '/_dsh/zen-remote/client/unshare'

export type RemoteStatusState = 'online' | 'offline' | 'revoked' | 'unpaired'

export type RemoteClosedReason = 'manual' | 'client' | 'idle'

/**
 * ONE paired server's serving state (MS-6): the same four facts the top
 * level has always carried, scoped to the server whose handshake minted the
 * `serverId`. The route (src/client-routes.ts, MS-5) serves these under
 * `servers`, keyed by serverId; the top level mirrors the FIRST pool entry
 * for the pre-MS-6 page.
 */
export interface RemoteServerStatusView {
  state: RemoteStatusState
  versionMismatch: boolean
  serverName: string
  bridgedPlugins: readonly string[]
  dshVersion?: string
  pluginBridge?: readonly PluginBridgeStatusView[]
  capabilities?: readonly string[]
  hostPlatform?: string
  hostHome?: string
}

export interface RemoteStatusView {
  state: RemoteStatusState
  versionMismatch: boolean
  serverName: string
  closed: Readonly<Record<string, RemoteClosedReason>>
  /** The plugins whose bridge verdict is bridged RIGHT NOW (PB-2; sorted
   * server-side). A garbage or missing field degrades to the empty list —
   * nothing is ever considered bridged on a shape the parse does not
   * trust. */
  bridgedPlugins: readonly string[]
  dshVersion?: string
  pluginBridge?: readonly PluginBridgeStatusView[]
  localDshVersion?: string
  localPlugins?: readonly LocalPluginInfo[]
  compatPolicy?: CompatPolicyBundle
  capabilities?: readonly string[]
  hostPlatform?: string
  hostHome?: string
  /** Whether the local host currently allows remote/PWA workspace management. */
  workspaceManage?: boolean
  /** Per-server views keyed by the handshake serverId (MS-6). A legacy body
   * without the field parses to the empty dict — the parts then fall back to
   * the top-level mirror. */
  servers: Readonly<Record<string, RemoteServerStatusView>>
  /** Whether the GET body carried a plain `servers` object, even an empty
   * one. Multi-server payloads must never fall back to the top-level mirror
   * for a serverId the dict did not answer. */
  hasServersMap: boolean
  /** Whether this view comes from a peer-mode node. */
  peerMode?: boolean
  /** Legacy gateway relay-quota exhaustion flag. */
  relayQuotaExhausted?: boolean
  /** Parsed relay quota snapshot; absent when the gateway has no quota data or the payload was invalid. */
  relayQuotaState?: RelayQuotaState
  /** Sanitized origins the quota action link was validated against. */
  relayQuotaActionOrigins?: readonly string[]
  /** When this view was parsed off a GET body. */
  asOf: number
}

export interface RemoteStatusSnapshot {
  ready: boolean
  view: RemoteStatusView | undefined
  readonly stale?: boolean
}

/** The tolerant per-entry parse the top level and the `servers` dict share:
 * a garbage shape is "not online yet", a garbage field degrades to its
 * default — never a throw into the polling loop. */
function parseServerStatusEntry(
  value: unknown,
  adapterPolicies?: Readonly<Record<string, AdapterCompatWindowPolicy>>,
): RemoteServerStatusView {
  const record = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const dshVersion = typeof record.dshVersion === 'string' && record.dshVersion !== '' ? record.dshVersion : undefined
  const pluginBridge = Array.isArray(record.pluginBridge)
    ? derivePluginBridgeStatuses(record.pluginBridge, adapterPolicies)
    : undefined
  const capabilities = Array.isArray(record.capabilities)
    ? record.capabilities.filter((item): item is string => typeof item === 'string' && item !== '')
    : undefined
  const hostPlatform = typeof record.hostPlatform === 'string' && record.hostPlatform !== '' ? record.hostPlatform : undefined
  const hostHome = typeof record.hostHome === 'string' && record.hostHome !== '' ? record.hostHome : undefined
  return {
    state: record.state === 'online' || record.state === 'revoked' || record.state === 'unpaired' ? record.state : 'offline',
    versionMismatch: record.versionMismatch === true,
    serverName: typeof record.serverName === 'string' ? record.serverName : '',
    bridgedPlugins: Array.isArray(record.bridgedPlugins)
      ? record.bridgedPlugins.filter((name): name is string => typeof name === 'string' && name !== '')
      : [],
    ...(dshVersion !== undefined ? { dshVersion } : {}),
    ...(pluginBridge !== undefined ? { pluginBridge } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(hostPlatform !== undefined ? { hostPlatform } : {}),
    ...(hostHome !== undefined ? { hostHome } : {}),
  }
}

/** Parse one GET body tolerantly: a garbage shape is "not online yet", a
 * garbage field degrades to its default — never a throw into the polling
 * loop. */
export function parseRemoteStatusBody(body: unknown, now: number): RemoteStatusView {
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const closed: Record<string, RemoteClosedReason> = {}
  if (record.closed !== null && typeof record.closed === 'object') {
    for (const [sessionId, reason] of Object.entries(record.closed as Record<string, unknown>)) {
      if (sessionId === '') continue
      closed[sessionId] = reason === 'client' || reason === 'idle' ? reason : 'manual'
    }
  }
  // MS-6: the per-server dict, keyed by the handshake serverId. A legacy
  // body without a `servers` object parses to the EMPTY dict with
  // `hasServersMap: false` — the parts then read the top-level mirror, the
  // pre-MS-6 answer. An explicit `servers: {}` sets `hasServersMap: true` so
  // multi-server consumers never inherit another server's mirror state.
  const compatPolicy = record.compatPolicy !== undefined && isPlainObject(record.compatPolicy)
    ? parseCompatPolicyBundle(record.compatPolicy)
    : undefined
  const adapterPolicies = compatPolicy?.adapters
  const hasServersMap = Object.prototype.hasOwnProperty.call(record, 'servers') && isPlainObject(record.servers)
  const servers: Record<string, RemoteServerStatusView> = {}
  if (hasServersMap) {
    for (const [serverId, entry] of Object.entries(record.servers as Record<string, unknown>)) {
      if (serverId === '') continue
      servers[serverId] = parseServerStatusEntry(entry, adapterPolicies)
    }
  }
  const localDshVersion = typeof record.localDshVersion === 'string' && record.localDshVersion !== '' ? record.localDshVersion : undefined
  const localPlugins = parseLocalPlugins(record.localPlugins)
  const quotaOrigins: string[] = []
  const addQuotaOrigin = (value: unknown): void => {
    if (typeof value !== 'string' || value.trim() === '') return
    try {
      const parsed = new URL(value.trim())
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '' && parsed.origin !== 'null' && !quotaOrigins.includes(parsed.origin)) {
        quotaOrigins.push(parsed.origin)
      }
    } catch {
    }
  }
  if (Array.isArray(record.relayQuotaActionOrigins)) {
    for (const origin of record.relayQuotaActionOrigins) addQuotaOrigin(origin)
  }
  addQuotaOrigin(record.gatewayOrigin)
  addQuotaOrigin(record.gatewayConsoleUrl)
  const relayQuotaState = parseRelayQuotaState(
    record.relayQuotaState,
    quotaOrigins,
  ) ?? undefined
  const relayQuotaExhausted = record.relayQuotaExhausted === true
  return {
    ...parseServerStatusEntry(record, adapterPolicies),
    closed,
    servers,
    hasServersMap,
    ...(localDshVersion !== undefined ? { localDshVersion } : {}),
    ...(localPlugins !== undefined ? { localPlugins } : {}),
    ...(compatPolicy !== undefined ? { compatPolicy } : {}),
    ...(typeof record.workspaceManage === 'boolean' ? { workspaceManage: record.workspaceManage } : {}),
    ...(record.peerMode === true ? { peerMode: true } : {}),
    ...(relayQuotaExhausted ? { relayQuotaExhausted: true } : {}),
    ...(relayQuotaState !== undefined ? { relayQuotaState } : {}),
    ...(quotaOrigins.length > 0 ? { relayQuotaActionOrigins: quotaOrigins } : {}),
    asOf: now,
  }
}

/**
 * Whether ONE plugin's bridge verdict is bridged RIGHT NOW, judged off the
 * `bridgedPlugins` list the remote-status body carries. Tolerant by the
 * same discipline as the parse: a garbage list (an older server that never
 * learned the field, a broken body) reads as "not bridged" — the hiding
 * rules stay in force unless the server positively says otherwise, never
 * the reverse. This is the pure core behind the
 * `html[data-zr-bridge-<plugin>]` stamp the remote-session stylesheet
 * spends.
 */
export function shouldStampBridgeAttribute(bridgedPlugins: unknown, plugin: string): boolean {
  return Array.isArray(bridgedPlugins) && bridgedPlugins.includes(plugin)
}

/**
 * Which server's facts ONE session reads (MS-6): given the session id on
 * screen, its virtual form names the owning serverId, and THAT server's
 * entry answers — per-server isolation for the icon, the banner and the
 * bridge stamp. A parsed multi-server payload (`hasServersMap: true`, even
 * an explicit `servers: {}`) is strict: a missing serverId answers
 * `undefined`, never the top-level mirror of the FIRST pool entry. Only a
 * legacy body without a `servers` object (`hasServersMap: false`) or no
 * session id at all falls back to the top-level view. Tolerant the same way
 * as the parse: hand-rolled views without `servers` never throw here; a
 * populated `servers` map they carry is treated as strict.
 */
export function resolveServerStatusView(
  view: RemoteStatusView | undefined | null,
  sessionId?: string,
): RemoteServerStatusView | undefined {
  if (view === undefined || view === null) return undefined
  if (sessionId === undefined || sessionId === '') return view
  const parts = fromVirtual(sessionId)
  const servers = view.servers ?? {}
  const hasServersMap = view.hasServersMap === true ||
    (view.hasServersMap === undefined && Object.keys(servers).length > 0)
  // A virtual session id maps to its owning serverId; a bare id is looked up
  // verbatim as a serverId.
  if (hasServersMap) return servers[parts?.serverId ?? sessionId]
  return view
}

/**
 * Whether the remote session CURRENTLY ON SCREEN has its own server's bridge
 * verdict going its way (MS-6): the verdict comes from the session's server
 * entry ({@link resolveServerStatusView}), not the page-wide mirror of the
 * FIRST pool entry — with several servers paired, A bridging a plugin must
 * not un-hide it over B's sessions. Tolerant like the 2-argument core it
 * wraps: a garbage or missing list reads as "not bridged".
 */
export function shouldStampBridgeForSession(
  view: RemoteStatusView | undefined,
  sessionId: string | undefined,
  plugin: string,
): boolean {
  return shouldStampBridgeAttribute(resolveServerStatusView(view, sessionId)?.bridgedPlugins, plugin)
}

/** The one plugin-name shape that needs no escaping: lowercase words joined by
 * single hyphens. Never starts with `-`, never contains `--`. */
const BRIDGE_STAMP_PLAIN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Build the html-level bridge stamp attribute name for one plugin.
 *
 * Two disjoint forms, so distinct plugin names NEVER share a stamp. Folding
 * every stray character to `-` sent `@scope/my-plugin`, `@scope-my/plugin`
 * and `my.plugin` to one attribute, so bridging any single one of them
 * un-hid all three:
 *
 * - a {@link BRIDGE_STAMP_PLAIN} name is used verbatim, byte-identical to the
 *   literal the adapter stylesheets gate on
 *   (`:not([data-zr-bridge-<plugin>="1"])`);
 * - every other name (scoped npm names, dots, underscores, uppercase, `--`,
 *   an empty string) takes `data-zr-bridge--<utf8 hex>`.
 *
 * The forms cannot collide: a plain name never begins with `-`. The hex is a
 * lossless encoding of the raw name, so the escape form is injective too. Both
 * forms are legal html attribute names (no `@`, `/`, `.` or quotes) and carry
 * no CSS selector metacharacters. */
export function bridgeStampAttribute(plugin: string): string {
  if (BRIDGE_STAMP_PLAIN.test(plugin)) return `data-zr-bridge-${plugin}`
  let hex = ''
  for (const byte of new TextEncoder().encode(plugin)) hex += byte.toString(16).padStart(2, '0')
  return `data-zr-bridge--${hex}`
}

/** The locale keys `describeRemoteStatus` needs. */
export type RemoteStatusTextKey =
  | 'remoteStatusOnline'
  | 'remoteStatusOffline'
  | 'remoteStatusMismatch'
  | 'remoteStatusRevoked'
  | 'remoteStatusUnpaired'
  | 'remoteStatusPeerOffline'
  | 'remoteStatusPeerRevoked'
  | 'remoteStatusPeerUnjoined'

/** Minimal shape of the framework `t` seat over the plugin's namespace. */
export type RemoteStatusFormatter = (key: RemoteStatusTextKey) => string

/** Default formatter: the plugin's Chinese dictionary. Components pass their
 * real framework `t`; this serves the pure-function callers (tests, check
 * scripts). */
export function createZhRemoteStatusFormatter(): RemoteStatusFormatter {
  return (key) => zh[key]
}

/** The icon's states and its hover line (T34, refined by T34-fix): online
 * (lit), offline (grey, reconnecting), mismatch (yellow, only ever while
 * online — an offline link outranks it), and `revoked` / `unpaired` as
 * states of their OWN (T34-fix) — the hover and the click say the precise
 * word, never "reconnecting", because neither recovers on its own. */
export interface RemoteStatusDescription {
  state: 'online' | 'offline' | 'mismatch' | 'revoked' | 'unpaired'
  hoverText: string
}

export function describeRemoteStatus(
  view: RemoteStatusView | undefined | null,
  t: RemoteStatusFormatter = createZhRemoteStatusFormatter(),
  /** MS-6: the session on screen — its virtual id picks its OWN server's
   * entry; omitted (or unanswered by the dict) keeps the pre-MS-6 top-level
   * read. */
  sessionId?: string,
): RemoteStatusDescription {
  const peer = view?.peerMode === true
  const status = resolveServerStatusView(view, sessionId)
  if (status === undefined) return { state: 'offline', hoverText: t(peer ? 'remoteStatusPeerOffline' : 'remoteStatusOffline') }
  if (status.state === 'revoked') return { state: 'revoked', hoverText: t(peer ? 'remoteStatusPeerRevoked' : 'remoteStatusRevoked') }
  if (status.state === 'unpaired') return { state: 'unpaired', hoverText: t(peer ? 'remoteStatusPeerUnjoined' : 'remoteStatusUnpaired') }
  if (status.state === 'online') {
    return status.versionMismatch
      ? { state: 'mismatch', hoverText: t('remoteStatusMismatch') }
      : { state: 'online', hoverText: t('remoteStatusOnline') }
  }
  return { state: 'offline', hoverText: t(peer ? 'remoteStatusPeerOffline' : 'remoteStatusOffline') }
}

/** The locale keys `bannerText` needs. */
export type RemoteBannerTextKey =
  | 'remoteBannerOffline'
  | 'remoteBannerRevoked'
  | 'remoteBannerUnpaired'
  | 'remoteBannerPeerOffline'
  | 'remoteBannerPeerRevoked'
  | 'remoteBannerPeerUnjoined'
  | 'remoteBannerClosedIdle'
  | 'remoteBannerClosedManual'
  | 'remoteBannerClosedClient'

export type RemoteBannerFormatter = (key: RemoteBannerTextKey) => string

/**
 * The composer banner copy for one virtual session (T34): the session's
 * closed reason — if the server closed this session — outranks the
 * link-level lines (offline, revoked / unpaired); a merely
 * offline link reads the temporarily-readonly copy, and a revoked token or
 * an unpaired client reads the "not coming back on its own" copy — both
 * stand a banner AND disable the input (the component raises its composer
 * block from whatever this returns), since neither recovers without the
 * settings page. `undefined` when nothing applies (online and not closed):
 * no banner.
 */
export function bannerText(
  view: RemoteStatusView | undefined | null,
  sessionId: string,
  t: RemoteBannerFormatter = (key) => zh[key],
): string | undefined {
  // The closed map is SESSION-keyed (virtual ids embed their server, so one
  // global dict cannot collide) and outranks every link-level line.
  const reason = view?.closed[sessionId]
  if (reason === 'idle') return t('remoteBannerClosedIdle')
  if (reason === 'client') return t('remoteBannerClosedClient')
  // 'manual' — and any word this build does not know (a newer server's
  // vocabulary): a closure with no certain reason reads as the manual close.
  if (reason !== undefined) return t('remoteBannerClosedManual')
  // MS-6: the link-level line reads the SESSION'S OWN server, not the page's
  // first-entry mirror.
  const peer = view?.peerMode === true
  const status = resolveServerStatusView(view, sessionId)
  if (status !== undefined) {
    if (status.state === 'offline') return t(peer ? 'remoteBannerPeerOffline' : 'remoteBannerOffline')
    // A revoked token / an unpaired client is not "reconnecting"
    // — the composer must not sit disabled on a promise no reconnect keeps.
    if (status.state === 'revoked') return t(peer ? 'remoteBannerPeerRevoked' : 'remoteBannerRevoked')
    if (status.state === 'unpaired') return t(peer ? 'remoteBannerPeerUnjoined' : 'remoteBannerUnpaired')
  }
  return undefined
}

/** Whether the page is currently visible — the same seam shares.ts uses to
 * keep the poll cadence visibility-shaped (testable via injection). */
export interface VisibilitySource {
  visible(): boolean
  subscribe(listener: () => void): () => void
}

/** The real source: `visibilitychange` off `document` (Node: always visible,
 * never notifying). */
export const documentVisibility: VisibilitySource = {
  visible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  subscribe: (listener) => {
    if (typeof document === 'undefined') return () => {}
    document.addEventListener('visibilitychange', listener)
    return () => { document.removeEventListener('visibilitychange', listener) }
  },
}

/**
 * the browser-side signal that a previously broken
 * link MAY be back. Two triggers, both cheap and event-driven (never polled):
 *
 *  - `window`'s `online` event — the browser's own reachability flag going
 *    true. Note this is a HINT, never proof: `navigator.onLine === true`
 *    means "an interface is up", not "the host is reachable". The host
 *    resolves the question with an authenticated `/ping` before anything
 *    reconnects.
 *  - `visibilitychange` → visible: a backgrounded tab (throttled timers, a
 *    possibly-changed network) coming back is the other moment a stale
 *    `offline` is most likely, and it costs one hint at most.
 *
 * Deliberately NOT wired: `window`'s `offline` event. Going offline needs no
 * action (the poll and the streams already notice), and firing a hint there
 * would only produce refused round-trips.
 */
export interface NetworkHintSource {
  subscribe(listener: () => void): () => void
}

/** The real source (Node / SSR: never notifying — a host has no navigator). */
export const windowNetworkHint: NetworkHintSource = {
  subscribe: (listener) => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
    const onOnline = (): void => { listener() }
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') listener()
    }
    window.addEventListener('online', onOnline)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('online', onOnline)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  },
}

/** How one `client/unshare` POST ended. A refused action carries the
 * backend's error `code` when it sent one (`not-shared`, `remote-mismatch`,
 * …). */
export type RemoteUnshareOutcome =
  | { ok: true }
  | { ok: false, code?: string, message?: string }

/** Compare two optional string arrays by element order and value. */
function stringArrayEquals(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function pluginBridgeListEquals(
  a: readonly PluginBridgeStatusView[] | undefined,
  b: readonly PluginBridgeStatusView[] | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.plugin !== y.plugin
      || x.localVersion !== y.localVersion
      || x.stateKey !== y.stateKey
      || x.serverVersion !== y.serverVersion
      || x.compatibility !== y.compatibility
      || x.olderSide !== y.olderSide
      || x.localSupport !== y.localSupport
      || x.serverSupport !== y.serverSupport
    ) {
      return false
    }
  }
  return true
}

function localPluginsEquals(
  a: readonly LocalPluginInfo[] | undefined,
  b: readonly LocalPluginInfo[] | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.plugin !== y.plugin
      || x.version !== y.version
      || x.stagedVersion !== y.stagedVersion
      || x.adapted !== y.adapted
    ) {
      return false
    }
  }
  return true
}

function serverStatusViewEquals(a: RemoteServerStatusView, b: RemoteServerStatusView): boolean {
  return a.state === b.state
    && a.versionMismatch === b.versionMismatch
    && a.serverName === b.serverName
    && a.dshVersion === b.dshVersion
    && a.hostPlatform === b.hostPlatform
    && a.hostHome === b.hostHome
    && stringArrayEquals(a.bridgedPlugins, b.bridgedPlugins)
    && pluginBridgeListEquals(a.pluginBridge, b.pluginBridge)
    && stringArrayEquals(a.capabilities, b.capabilities)
}

function relayQuotaStateEquals(a: RelayQuotaState | undefined, b: RelayQuotaState | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.level === b.level
    && a.pct === b.pct
    && a.usedBytes === b.usedBytes
    && a.baseQuotaBytes === b.baseQuotaBytes
    && a.packRemainingBytes === b.packRemainingBytes
    && a.packTotalBytes === b.packTotalBytes
    && a.softThrottled === b.softThrottled
    && a.hardStopped === b.hardStopped
    && a.softThrottleRateKbps === b.softThrottleRateKbps
    && a.actionUrl === b.actionUrl
    && a.actionKind === b.actionKind
}

function stringListEquals(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  if (a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

function closedMapEquals(
  a: Readonly<Record<string, RemoteClosedReason>>,
  b: Readonly<Record<string, RemoteClosedReason>>,
): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false
  }
  return true
}

/** Structural equality for RemoteStatusView, ignoring the parse timestamp `asOf`. */
function remoteStatusViewEquals(a: RemoteStatusView, b: RemoteStatusView): boolean {
  if (!serverStatusViewEquals(a, b)) return false
  if (a.localDshVersion !== b.localDshVersion) return false
  if (!localPluginsEquals(a.localPlugins, b.localPlugins)) return false
  if (!compatPolicyEquals(a.compatPolicy, b.compatPolicy)) return false
  if (a.workspaceManage !== b.workspaceManage) return false
  if (a.peerMode !== b.peerMode) return false
  if (a.relayQuotaExhausted !== b.relayQuotaExhausted) return false
  if (!relayQuotaStateEquals(a.relayQuotaState, b.relayQuotaState)) return false
  if (!stringListEquals(a.relayQuotaActionOrigins, b.relayQuotaActionOrigins)) return false
  if (a.hasServersMap !== b.hasServersMap) return false
  if (!closedMapEquals(a.closed, b.closed)) return false
  const aServerKeys = Object.keys(a.servers)
  const bServerKeys = Object.keys(b.servers)
  if (aServerKeys.length !== bServerKeys.length) return false
  for (const key of aServerKeys) {
    if (!Object.prototype.hasOwnProperty.call(b.servers, key)) return false
    if (!serverStatusViewEquals(a.servers[key]!, b.servers[key]!)) return false
  }
  return true
}

/** The store face the two T34 parts share. */
export interface RemoteStatusStore {
  getSnapshot(): RemoteStatusSnapshot
  /** Monotonic sequence incremented on every healthy status response without
   * triggering subscriber notifications when the view is structurally unchanged. */
  getVerifiedSeq(): number
  subscribe(listener: () => void): () => void
  /** GET now (latest-wins). @returns whether an ok body landed. */
  refresh(): Promise<boolean>
  /** POST client/unshare for one VIRTUAL session id, then refresh.
   * @returns the action's outcome. */
  unshare(sessionId: string): Promise<RemoteUnshareOutcome>

  /** fire one network-restored hint now (the same
   * controlled round the window `online` event drives). Exposed for tests
   * and for a host-side manual probe; never bypasses the host's probe. */
  notifyNetworkRestored(): void
}

/** Poll cadence while the page is visible and at least one part is mounted
 * (T34: 15 秒). */
export const REMOTE_STATUS_POLL_MS = 15_000

/** Hard upper bound for one status GET before marking the snapshot stale and
 * freeing the poll slot so repeated slow failures cannot outrun the 15s
 * cadence indefinitely. */
export const REMOTE_STATUS_REQUEST_TIMEOUT_MS = 10_000

/** The minimum gap between two client-side network hints — the same 3s the
 * host's `networkRestored()` enforces, so the two never fight. `hintGapMs`
 * injects a smaller one (tests). */
const NETWORK_HINT_CLIENT_GAP_MS = 3_000

/**
 * Build one store over an injectable fetch and visibility source — the
 * shares-store discipline: latest-wins (an earlier request answering late
 * never overwrites a newer table), every GET failure fails its own round,
 * the timer is real while visible and gone while hidden, and becoming
 * visible pulls once immediately. `pollMs` exists for tests: the shipped
 * cadence is far too slow to observe. `hintGapMs` exists for the same
 * reason: the shipped hint gap (default 3000) is far too slow to observe.
 */
export function createRemoteStatusStore(
  fetchImpl: typeof fetch,
  visibility: VisibilitySource = documentVisibility,
  pollMs: number = REMOTE_STATUS_POLL_MS,
  /** the network-restored hint source. Omitted → no
   * hint wiring (a host mount, or a test). */
  networkHint?: NetworkHintSource,
  /** the minimum gap between two client-side hints, ms; default 3000 (the
   * same anti-storm gap the host enforces). Exists for tests, like
   * `pollMs`: the shipped gap is far too slow to observe. */
  hintGapMs: number = NETWORK_HINT_CLIENT_GAP_MS,
  /** per-request timeout, ms; default 10000 (< 15000 poll cadence). */
  requestTimeoutMs: number = REMOTE_STATUS_REQUEST_TIMEOUT_MS,
): RemoteStatusStore {
  const gate = createAsyncGenerationGate()
  const listeners = new Set<() => void>()
  let snapshot: RemoteStatusSnapshot = Object.freeze({ ready: false, view: undefined })
  let verifiedSeq = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let offVisibility: (() => void) | undefined

  const publish = (): void => {
    for (const listener of [...listeners]) listener()
  }

  let inFlightToken: number | null = null
  let activeTimer: ReturnType<typeof setTimeout> | undefined
  const pendingWaiters: Array<{ token: number; resolve: (ok: boolean) => void }> = []

  const clearActiveFlight = (token: number): void => {
    if (inFlightToken !== token) return
    inFlightToken = null
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer)
      activeTimer = undefined
    }
  }

  const settleUpTo = (token: number, ok: boolean): void => {
    for (let i = pendingWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = pendingWaiters[i]!
      if (waiter.token <= token) {
        pendingWaiters.splice(i, 1)
        waiter.resolve(ok)
      }
    }
  }

  const markStale = (): void => {
    if (snapshot.stale === true) return
    snapshot = Object.freeze({ ready: snapshot.ready, view: snapshot.view, stale: true })
    publish()
  }

  const applyBody = (body: unknown, syncReqId: number): void => {
    verifiedSeq += 1
    const nextView = parseRemoteStatusBody(body, Date.now())
    const frozenView = Object.freeze(nextView)
    publishQuotaSyncPayload(
      syncReqId,
      {
        relayQuotaState: frozenView.relayQuotaState,
        relayQuotaExhausted: frozenView.relayQuotaExhausted === true,
        relayQuotaActionOrigins: frozenView.relayQuotaActionOrigins ?? [],
      },
      'store',
      frozenView,
    )
    if (
      snapshot.ready
      && snapshot.stale !== true
      && snapshot.view !== undefined
      && remoteStatusViewEquals(snapshot.view, frozenView)
    ) {
      return
    }
    snapshot = Object.freeze({ ready: true, view: frozenView })
    publish()
  }

  const refresh = (): Promise<boolean> => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer)
      activeTimer = undefined
    }
    const attempt = gate.begin()
    const syncReqId = beginQuotaSyncRequest()
    inFlightToken = attempt.token
    const promise = new Promise<boolean>((resolve) => {
      pendingWaiters.push({ token: attempt.token, resolve })
    })
    if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0) {
      const timerHandle = setTimeout(() => {
        if (!attempt.isCurrent()) return
        gate.invalidate()
        clearActiveFlight(attempt.token)
        markStale()
        settleUpTo(attempt.token, false)
      }, requestTimeoutMs)
      ;(timerHandle as { unref?: () => void }).unref?.()
      activeTimer = timerHandle
    }
    void (async () => {
      try {
        const res = await fetchImpl(
          REMOTE_STATUS_ROUTE,
          { cache: 'no-store', signal: attempt.signal },
        )
        if (!attempt.isCurrent()) return
        // 404 during a plugin reload, a 5xx, a broken body — all fail exactly
        // this round: keep the last view, mark stale, retry next tick.
        if (!res.ok) {
          clearActiveFlight(attempt.token)
          markStale()
          settleUpTo(attempt.token, false)
          return
        }
        const body = await res.json().catch(() => undefined) as unknown
        if (!attempt.isCurrent()) return
        if (body === undefined || body === null || typeof body !== 'object') {
          clearActiveFlight(attempt.token)
          markStale()
          settleUpTo(attempt.token, false)
          return
        }
        clearActiveFlight(attempt.token)
        applyBody(body, syncReqId)
        settleUpTo(attempt.token, true)
      } catch {
        if (!attempt.isCurrent()) return
        clearActiveFlight(attempt.token)
        markStale()
        settleUpTo(attempt.token, false)
      }
    })()
    return promise
  }

  const unshare = async (sessionId: string): Promise<RemoteUnshareOutcome> => {
    let outcome: RemoteUnshareOutcome = { ok: false }
    try {
      const res = await fetchImpl(CLIENT_UNSHARE_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: unknown, error?: { code?: unknown, message?: unknown } }
      if (res.ok && body.ok === true) outcome = { ok: true }
      else {
        outcome = { ok: false }
        const error = body.error !== null && typeof body.error === 'object' ? body.error : {}
        if (typeof error.code === 'string') outcome.code = error.code
        if (typeof error.message === 'string') outcome.message = error.message
      }
    } catch {
      outcome = { ok: false }
    }
    // The action landed (or demonstrably failed) — refresh so the next
    // render reflects the table the route now serves.
    void refresh()
    return outcome
  }

  const startTimer = (): void => {
    if (timer === undefined) {
      timer = setInterval(() => {
        if (inFlightToken === null) void refresh()
      }, pollMs)
    }
  }

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const onVisibility = (): void => {
    if (listeners.size === 0) return
    if (visibility.visible()) {
      // Becoming visible pulls once immediately, then resumes the cadence.
      void refresh()
      startTimer()
    } else {
      // Hidden: the timer is really gone, not just gated inside the tick.
      stopTimer()
    }
  }

  const syncPolling = (): void => {
    if (listeners.size === 0) {
      stopTimer()
      if (offVisibility !== undefined) {
        offVisibility()
        offVisibility = undefined
      }
      return
    }
    if (offVisibility === undefined) offVisibility = visibility.subscribe(onVisibility)
    if (!visibility.visible()) {
      stopTimer()
      return
    }
    if (timer === undefined) {
      // Fresh run — first subscriber (or a return to visibility): pull once
      // right away instead of leaving the first view one cadence away.
      void refresh()
      startTimer()
    }
  }

  // The chain is: hint → POST client/network-hint → host runs probeHealth()
  // (authenticated GET /ping) → only a reachable host advances to
  // networkRestored() (which is itself offline-only + 3s-gapped) → the next
  // status poll reflects the new state, and the intercept layer's $zr/events
  // leg reopens on its own once the relay reads online.
  // THREE client-side guards keep a flapping machine from turning the hint
  // into a poll: a healthy-link gate (the last status read said `online` —
  // nothing to retire), an in-flight slot (one hint at a time), and a
  // minimum gap (the same 3s the host enforces, so the two never fight).
  let hintInFlight = false
  let lastHintAt = 0

  const sendNetworkHint = async (): Promise<void> => {
    // The healthy-link gate: a hint exists to retire a stale `offline`. While
    // the last status read says `online`, a tab switch or a browser `online`
    // event must not spend the hint→ping→refresh triple. `view` undefined
    // (no GET answered yet) passes — conservative before the first read.
    if (snapshot.view?.state === 'online') return
    if (hintInFlight) return
    const now = Date.now()
    if (now - lastHintAt < hintGapMs) return
    lastHintAt = now
    hintInFlight = true
    try {
      await fetchImpl(NETWORK_HINT_ROUTE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    } catch {
      // A hint that cannot be delivered is simply dropped — the poll and the
      // streams are still the truth, and the next event tries again.
    } finally {
      hintInFlight = false
      // Whatever the hint achieved, re-read the status so the UI stops
      // showing a stale `offline` the moment the host is back.
      void refresh()
    }
  }

  let offNetworkHint: (() => void) | undefined
  const startHintWiring = (): void => {
    if (networkHint === undefined || offNetworkHint !== undefined) return
    offNetworkHint = networkHint.subscribe(() => { void sendNetworkHint() })
  }

  return {
    getSnapshot: () => snapshot,
    getVerifiedSeq: () => verifiedSeq,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      syncPolling()
      startHintWiring()
      return () => {
        listeners.delete(listener)
        syncPolling()
        // The hint listener follows the subscribers: no page, no hints.
        if (listeners.size === 0 && offNetworkHint !== undefined) {
          offNetworkHint()
          offNetworkHint = undefined
        }
      }
    },
    refresh,
    unshare,
    notifyNetworkRestored: () => { void sendNetworkHint() },
  }
}

let singleton: RemoteStatusStore | undefined

/**
 * The subscribe face both T34 parts hand `useSyncExternalStore`: a VIRTUAL-id
 * session subscribes to the store — the subscription is what keeps it
 * polling — while a local session gets a no-op, so a page showing only local
 * sessions (a host's own view of itself) never opens a subscription and never
 * sends a remote-status request. Pure over (store, sessionId) so the
 * desktop-gate test drives it with a counting fake fetch.
 */
export function subscribeIfVirtual(store: RemoteStatusStore, sessionId: string, listener: () => void): () => void {
  return isVirtual(sessionId) ? store.subscribe(listener) : () => {}
}

/** The page-wide store every registered part reads — one poll loop no
 * matter how many of the icon and banner parts are mounted at once. Created
 * lazily over the real fetch, so check scripts never construct it. */
export function getRemoteStatusStore(): RemoteStatusStore {
  // Node / SSR: `windowNetworkHint.subscribe` returns a no-op detacher and
  // never fires (there is no `window`), so a host mount is unaffected.
  singleton ??= createRemoteStatusStore(
    (input, init) => fetch(input, init),
    documentVisibility,
    REMOTE_STATUS_POLL_MS,
    windowNetworkHint,
  )
  return singleton
}
