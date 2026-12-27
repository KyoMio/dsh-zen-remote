import { withPeer } from './owner-peer.js'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { classifyVapidSubject } from './config.js'
import type { ConfigSource, VapidSubjectStatus, ZenRemoteConfig } from './config.js'
import { resolveCompatPolicy } from './compat-policy.js'
import { responseJson, sameOriginPost } from './http.js'
import type { BridgeRegistry } from './plugin-bridge.js'
import type { RelayGateway } from './relay-server.js'
import { restoreBusy } from './share-ops.js'
import type { AgentStatusLike } from './share-ops.js'
import type { ShareStore } from './share-store.js'
import type { HostedPwaGuidance } from './hosted-pwa/guidance.js'
import type { PeerEngineStatus } from './peer/engine.js'

/** Prefix all admin routes live under (one webServer prefix registration). */
export const ADMIN_ROUTE_PREFIX = '/_dsh/zen-remote/admin'

export const ADMIN_STATUS_ROUTE = `${ADMIN_ROUTE_PREFIX}/status`

export const ADMIN_PAIR_ROUTE = `${ADMIN_ROUTE_PREFIX}/pair`

export const ADMIN_ACTION_ROUTE = `${ADMIN_ROUTE_PREFIX}/action`

export const ADMIN_PUSH_TEST_ROUTE = `${ADMIN_ROUTE_PREFIX}/push-test`

export const ADMIN_SHARES_ROUTE = `${ADMIN_ROUTE_PREFIX}/shares`

export const ADMIN_PLUGIN_BRIDGE_ROUTE = `${ADMIN_ROUTE_PREFIX}/plugin-bridge`

export const ADMIN_HOSTED_TICKET_ROUTE = `${ADMIN_ROUTE_PREFIX}/hosted-ticket`

const GATEWAY_TIMEOUT_MS = 5000

const MAX_BODY_BYTES = 16 * 1024

const TEST_PUSH_TAG = 'dsh-zen-remote-test'

/** The device-management verbs this surface forwards. `new-code` is
 * deliberately absent: minting codes is the pair route's job, and forwarding
 * it twice would only blur which surface created the live code. */
const FORWARDABLE_ACTIONS: ReadonlySet<string> = new Set([
  'set-role',
  'set-kind',
  'set-push',
  'rename',
  'revoke',
  'revoke-all',
  'approve-hosted',
  'reject-hosted',
  'set-hosted-auto-approve',
])

const SHARE_ACTIONS: ReadonlySet<string> = new Set(['share', 'unshare', 'unshare-all'])

const PROJECTION_TIMEOUT_MS = 5000

/** Maximum concurrent cold-session title fallback lookups (`session/projections`)
 * per admin handler instance — strictly below DSH's 5-slot cold observation LRU
 * so missing summaries never thrash the host cache. */
const MAX_TITLE_FALLBACK_CONCURRENCY = 3

const TEST_PUSH_COPY = {
  zh: { title: 'DSH 测试推送', body: '这是一条来自 dsh-zen-remote 设置页的测试通知' },
  en: { title: 'DSH Test Push', body: 'This is a test notification from the dsh-zen-remote settings page' },
} as const

/**
 * One rejection carrying the status the client should see.
 *
 * Fields are assigned in the body rather than declared as constructor
 * parameter properties: check scripts import these modules through Node's
 * strip-only type stripping, which rejects that syntax (same reason as
 * UploadError in index.ts).
 */
class AdminError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'AdminError'
    this.status = status
    this.code = code
  }
}

export type AdminAdmission = { readonly peer: unknown } | { readonly rejection: 401 | 403 | 503 }

/** Map an admission refusal status to the wire error code across host routes. */
export function admitRejectionCode(rejection: 401 | 403 | 503): 'unauthorized' | 'forbidden' | 'service-unavailable' {
  switch (rejection) {
    case 401: return 'unauthorized'
    case 403: return 'forbidden'
    case 503: return 'service-unavailable'
  }
}

export interface AdminConfigSnapshot {
  values: ZenRemoteConfig
  sources: Record<keyof ZenRemoteConfig, ConfigSource>
}

const INGRESS_FIELDS = [
  'ingressMode',
  'ingressDomain',
  'ingressHttpsPort',
  'ingressAcmeEmail',
  'ingressPublicUrl',
] as const

type IngressField = (typeof INGRESS_FIELDS)[number]

export interface AdminPublicConfig {
  values: Omit<ZenRemoteConfig, IngressField>
  sources: Omit<Record<keyof ZenRemoteConfig, ConfigSource>, IngressField>
}

function publicConfigSnapshot(snapshot: AdminConfigSnapshot): AdminPublicConfig {
  const values = { ...snapshot.values } as Record<string, unknown>
  const sources = { ...snapshot.sources } as Record<string, unknown>
  for (const field of INGRESS_FIELDS) {
    delete values[field]
    delete sources[field]
  }
  return {
    values: values as Omit<ZenRemoteConfig, IngressField>,
    sources: sources as AdminPublicConfig['sources'],
  }
}

function redactVapidConfig(config: AdminPublicConfig): AdminPublicConfig {
  const values = { ...config.values } as Record<string, unknown>
  const sources = { ...config.sources } as Record<string, unknown>
  delete values.vapidSubject
  delete sources.vapidSubject
  return {
    values: values as AdminPublicConfig['values'],
    sources: sources as AdminPublicConfig['sources'],
  }
}

export interface AdminHandlerOptions {
  /** The connection service's admit, injected by apply(); tests fake it. */
  admit: (req: IncomingMessage) => AdminAdmission
  gatewayBase: string | (() => string)
  /** Fresh resolveConfig() per call — volatile row fields must not go stale,
   * and the test-push copy reads its `lang` from here per request. */
  getConfig: () => AdminConfigSnapshot
  timeoutMs?: number
  /** The shared-session table backing the shares routes (T33a). Absent — a
   * composition that never built the table — and both shares routes answer
   * 404 like any unknown admin path. */
  store?: ShareStore
  /** The typertGateway service, looked up PER REQUEST through the host
   * context's reflection layer (`ctx.get`: no inject requirement, undefined
   * when the composition has none). Titles and the share action's existence
   * check go through it; a failed lookup degrades — titles are null and
   * share trusts the table alone. The lookup itself must never be allowed to
   * throw into the route, so callers wrap it. */
  typert?: () => RelayGateway | undefined
  /** The owner Peer gateway calls are made as (DSH 0.2.1-alpha.3+); see owner-peer.ts. */
  getPeer?: () => unknown
  listAgents?: () => readonly AgentStatusLike[]
  viewerCount?: (sessionId: string) => number
  projectionTimeoutMs?: number
  sessionQuery?: () => SessionQueryLike | undefined
  /** Live DSH host version string (e.g. `0.2.3-alpha.4` or `'unknown'`). */
  getDshVersion?: () => string
  /** Whether the running DSH host supports remote execution environments (`environmentOption/*`). */
  getRemoteEnvironmentsSupported?: () => boolean | undefined
  /** Synchronized hosted / gateway-tls PWA diagnostic guidance for peer mode. */
  getHostedGuidance?: () => HostedPwaGuidance | null
  getPeerStatus?: () => PeerEngineStatus | undefined
  /** Effective VAPID subject classification: explicit config, the
   * official OAuth account email auto-fill, the hosted gateway fallback, or
   * the unconfigured placeholder. */
  getVapidSubjectStatus?: () => { status: VapidSubjectStatus; vapidSubject: string }
  pluginBridge?: {
    registry: BridgeRegistry
    getConsent: () => Record<string, boolean>
    adaptedPlugins?: () => ReadonlySet<string>
  }
}

/** The slice of the sessionQuery service the share action reads (RT
 * dsh-session-query): `observeSession` answers a caller-owned lease over an
 * immutable cut — `header` is the session's durable header — and the lease
 * is released through the standard `Symbol.dispose` protocol. Declared
 * structurally: the providing package is optional here and the tests feed
 * plain objects. */
export interface SessionObservationLike {
  header?: { origin?: unknown } | undefined
}

export interface SessionQueryLike {
  observeSession(sessionId: string): Promise<SessionObservationLike>
}

export type AdminHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

/**
 * Read the whole body under the cap and demand one JSON object. An empty
 * body counts as `{}` — the gateway's own reader treats absence the same
 * way, and the push-test button posts no body at all.
 */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  // A declared oversized body is refused before a byte is read, so the client
  // gets its 400 without the server (or the phone) spending the whole body on
  // the wire. The streaming cap below remains as the chunked-body guard.
  const declared = req.headers['content-length']
  const expected = declared === undefined ? undefined : Number(declared)
  if (expected !== undefined && Number.isSafeInteger(expected) && expected > MAX_BODY_BYTES) {
    throw new AdminError(400, 'bad-request', `request body exceeds the ${MAX_BODY_BYTES}-byte limit`)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > MAX_BODY_BYTES) {
      throw new AdminError(400, 'bad-request', `request body exceeds the ${MAX_BODY_BYTES}-byte limit`)
    }
    chunks.push(bytes)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AdminError(400, 'bad-request', 'request body must be valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdminError(400, 'bad-request', 'request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

interface GatewayReply {
  status: number
  body: unknown
}

/**
 * One call to the gateway AS the local machine: a fresh loopback connection
 * with only the headers this call needs. No cookie, no Origin, and above all
 * no X-Forwarded-* — any of those would make the gateway's isLocalDirect
 * classify the call as proxied/remote and refuse the local-only surface.
 * Resolves with whatever parsable JSON the gateway returned, at any status;
 * deciding what that means for the route is the caller's job.
 */
async function callGateway(options: AdminHandlerOptions, method: 'GET' | 'POST', path: string, payload?: unknown): Promise<GatewayReply> {
  const body = payload === undefined ? undefined : JSON.stringify(payload)
  const base = typeof options.gatewayBase === 'function' ? options.gatewayBase() : options.gatewayBase
  return await new Promise((resolve, reject) => {
    const request = httpRequest(
      new URL(path, base),
      {
        method,
        headers: body === undefined
          ? undefined
          : { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)) },
        signal: AbortSignal.timeout(options.timeoutMs ?? GATEWAY_TIMEOUT_MS),
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        response.on('error', () => {
          reject(new AdminError(502, 'gateway-unreachable', 'The gateway response failed'))
        })
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          } catch {
            reject(new AdminError(502, 'gateway-unreachable', 'The gateway returned an unparsable response'))
          }
        })
      },
    )
    request.on('error', () => {
      reject(new AdminError(502, 'gateway-unreachable', 'The gateway did not answer'))
    })
    request.end(body)
  })
}

/**
 * One gateway round-trip for a state-changing route. A 2xx reply relays to
 * the browser verbatim; anything else becomes a 502 error envelope — the
 * gateway DID answer, but with a refusal the settings page must not mistake
 * for success (and must not see raw, since the envelope shape is ours).
 */
async function relay(options: AdminHandlerOptions, method: 'GET' | 'POST', path: string, payload: unknown, res: ServerResponse): Promise<void> {
  const reply = await callGateway(options, method, path, payload)
  if (reply.status < 200 || reply.status >= 300) {
    responseJson(res, 502, { ok: false, error: { code: 'gateway-error', status: reply.status } })
    return
  }
  responseJson(res, reply.status, reply.body)
}

function testPushPayload(lang: ZenRemoteConfig['lang']): { title: string; body: string; tag: string } {
  return { ...(lang === 'en' ? TEST_PUSH_COPY.en : TEST_PUSH_COPY.zh), tag: TEST_PUSH_TAG }
}

function isVapidSubjectStatus(value: unknown): value is VapidSubjectStatus {
  return value === 'configured'
    || value === 'oauth-auto'
    || value === 'hosted-fallback'
    || value === 'missing'
}

// The browser can see connection counts. Identities, network IDs, endpoints
// and the roster stay on the local-only peer/status route.
export function peerOverview({ gatewayState, peers, relayQuotaExhausted }: PeerEngineStatus) {
  const active = peers.filter(peer => peer.state === 'eligible')
  // The engine keeps its last paths during reconnect. Direct links can
  // survive that interval, while relays need an authorized gateway.
  const relayAvailable = gatewayState === 'authorized' && !relayQuotaExhausted
  return {
    gatewayState,
    peerCount: peers.length,
    directCount: active.filter(peer => peer.path === 'lan' || peer.path === 'p2p').length,
    relayCount: relayAvailable ? active.filter(peer => peer.path === 'relay').length : 0,
    mountedCount: peers.filter(peer => peer.mounted).length,
  }
}

async function respondStatus(options: AdminHandlerOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const viaGateway = req.headers['x-zen-remote-via'] !== undefined
  const rawConfig = options.getConfig()
  const config = publicConfigSnapshot(rawConfig)
  let gateway: unknown = null
  let gatewayStatus: number | null = null
  let gatewayReachable = false
  try {
    const reply = await callGateway(options, 'GET', '/lan-gate/status')
    gatewayStatus = reply.status
    // A parsable JSON reply is not automatically a healthy gateway: an error
    // envelope (403, 500) must not surface as "reachable".
    if (reply.status >= 200 && reply.status < 300) {
      gateway = reply.body
      gatewayReachable = true
    }
  } catch {
    // No answer at all (refused, reset, timeout, non-JSON): gatewayStatus
    // stays null and the settings page renders from config alone.
  }
  // A remote device may see the device list but never the live pairing
  // code — and never the untrusted-proxy detection or the web-claim record
  // (GW-fix-2/L1, GW-9): both are server-owner surfaces carrying network
  // topology facts and device ids a remote device has no business reading.
  if (viaGateway && gateway !== null && typeof gateway === 'object') {
    ;(gateway as { pairing?: unknown }).pairing = null
    ;(gateway as { lastForwardedSource?: unknown }).lastForwardedSource = null
    ;(gateway as { lastWebClaim?: unknown }).lastWebClaim = null
    // The local boot history can contain request paths from other devices.
    delete (gateway as { pwaDiag?: unknown }).pwaDiag
    delete (gateway as { vapidSubject?: unknown }).vapidSubject
    const hostedObj = (gateway as { hosted?: unknown }).hosted
    if (hostedObj !== null && typeof hostedObj === 'object') {
      ;(hostedObj as { pendingApprovals?: unknown }).pendingApprovals = []
    }
  }
  const dshVersion = options.getDshVersion?.()
  const localPlugins = options.pluginBridge !== undefined
    ? (() => {
        const adapted = options.pluginBridge.adaptedPlugins?.() ?? new Set<string>()
        return options.pluginBridge.registry.list().map((declaration) => ({
          plugin: declaration.plugin,
          version: declaration.version,
          adapted: adapted.has(declaration.plugin),
        }))
      })()
    : undefined
  const remoteEnvironmentsSupported = options.getRemoteEnvironmentsSupported?.()
  const hostedGuidance = options.getHostedGuidance?.() ?? null
  const peer = viaGateway && config.values.role === 'peer' ? options.getPeerStatus?.() : undefined
  const vapid = options.getVapidSubjectStatus?.()
  const fallbackVapid = classifyVapidSubject({
    configured: config.values.vapidSubject,
    configuredSource: config.sources.vapidSubject,
  })
  const gatewayVapid = gateway !== null && typeof gateway === 'object'
    ? (gateway as { vapidSubject?: unknown }).vapidSubject
    : undefined
  const gatewayVapidStatus = gateway !== null && typeof gateway === 'object'
    ? (gateway as { vapidSubjectStatus?: unknown }).vapidSubjectStatus
    : undefined
  const gatewayVapidSubject = typeof gatewayVapid === 'string' && gatewayVapid !== '' ? gatewayVapid : undefined
  const childVapidStatus: VapidSubjectStatus | undefined = isVapidSubjectStatus(gatewayVapidStatus)
    ? gatewayVapidStatus
    : undefined
  const childAuthoritative = gatewayReachable && childVapidStatus !== undefined
  const vapidSubjectStatus: VapidSubjectStatus = childAuthoritative && childVapidStatus !== undefined
    ? childVapidStatus
    : vapid?.status ?? childVapidStatus ?? fallbackVapid.status
  const vapidSubject = childAuthoritative && childVapidStatus !== undefined
    ? (gatewayVapidSubject ?? fallbackVapid.vapidSubject)
    : (vapid?.vapidSubject ?? gatewayVapidSubject ?? fallbackVapid.vapidSubject)
  const responseConfig = viaGateway ? redactVapidConfig(config) : config
  const compatPolicy = resolveCompatPolicy(process.env)
  responseJson(res, 200, {
    ok: true,
    gateway,
    gatewayReachable,
    gatewayStatus,
    config: responseConfig,
    viaGateway,
    vapidSubjectStatus,
    ...(viaGateway ? {} : { vapidSubject }),
    ...(!viaGateway ? { ingressMode: rawConfig.values.ingressMode } : {}),
    ...(peer !== undefined ? { peerOverview: peerOverview(peer) } : {}),
    ...(typeof dshVersion === 'string' && dshVersion !== '' ? { dshVersion } : {}),
    ...(localPlugins !== undefined ? { localPlugins } : {}),
    compatPolicy,
    ...(typeof remoteEnvironmentsSupported === 'boolean' ? { remoteEnvironmentsSupported } : {}),
    ...(hostedGuidance !== null ? { hostedGuidance } : {}),
  })
}

/** What one `session/projections` call can turn out to be. `no-gateway` is
 * the composition without the service; `no-session` is DSH's own null
 * answer for a dead session id; `values` carries the projection values
 * (empty object when they arrived in an unexpected shape). */
type ProjectionOutcome =
  | { kind: 'no-gateway' }
  | { kind: 'no-session' }
  | { kind: 'values'; values: Record<string, unknown> }

function typertGatewayOf(options: AdminHandlerOptions): RelayGateway | undefined {
  try {
    return options.typert?.()
  } catch {
    return undefined
  }
}

/**
 * One call to the typert gateway's `session/projections`, under the per-call
 * timeout. Every failure mode the route can survive is a VALUE here — only
 * a transport failure or a timeout throws, and the caller decides what those
 * mean (titles: null; existence: 502). The typert lookup runs INSIDE the
 * guard: a throwing lookup is a degraded composition, not a route failure.
 * The timeout rides the call's cancellation signal (`AbortSignal.timeout`,
 * the same shape the relay passes into gateway calls), so a timed-out
 * invocation is actually STOPPED, not merely abandoned by the waiter.
 */
async function projectionOf(options: AdminHandlerOptions, sessionId: string): Promise<ProjectionOutcome> {
  const gateway = typertGatewayOf(options)
  if (gateway === undefined) return { kind: 'no-gateway' }
  const value = await gateway.invoke(withPeer({
    namespace: 'session',
    method: 'projections',
    args: { request: { sessionId } },
    signal: AbortSignal.timeout(options.projectionTimeoutMs ?? PROJECTION_TIMEOUT_MS),
  }, options.getPeer))
  if (value === null || value === undefined) return { kind: 'no-session' }
  const values = (value as { values?: unknown }).values
  return {
    kind: 'values',
    values: values !== null && typeof values === 'object' ? (values as Record<string, unknown>) : {},
  }
}

/**
 * Parse a `session/list` response into a `sessionId -> title` map.
 * Explicit `null` values (unnamed sessions before their first `session/title`
 * event) are stored in the map so callers preserve `null` without falling back
 * to a cold `session/projections` read; missing entries or invalid shapes are
 * omitted (or return `undefined` to trigger full fallback).
 */
function extractSummaryTitles(result: unknown): Map<string, string | null> | undefined {
  if (result === null || typeof result !== 'object') return undefined
  const items = (result as { items?: unknown }).items
  if (!Array.isArray(items)) return undefined
  const titles = new Map<string, string | null>()
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const sessionId = (item as { sessionId?: unknown }).sessionId
    if (typeof sessionId !== 'string' || sessionId === '') continue
    const values = (item as { projections?: { values?: unknown } }).projections?.values
    if (values === null || typeof values !== 'object' || Array.isArray(values)) continue
    if (!Object.prototype.hasOwnProperty.call(values, 'title')) continue
    const title = (values as { title?: unknown }).title
    if (typeof title === 'string' || title === null) titles.set(sessionId, title)
  }
  return titles
}

/**
 * One session title through `session/projections`. Anything other than a
 * string answer — a null projection (session gone), a service-less or
 * degraded composition, a transport failure, a timeout — is `null`, and one
 * failed title must never fail the listing around it.
 */
async function titleOf(options: AdminHandlerOptions, sessionId: string): Promise<string | null> {
  try {
    const outcome = await projectionOf(options, sessionId)
    if (outcome.kind !== 'values') return null
    const title = outcome.values.title
    return typeof title === 'string' ? title : null
  } catch {
    return null
  }
}

/**
 * Prove a session exists before `share` enters it into the table, and hand
 * back its projection values for the caller's follow-up checks. The same
 * `session/projections` call the titles use, where a `null` projection IS
 * the "no such live session" answer. A transport failure or timeout is NOT
 * a null — it refuses with 502 rather than quietly sharing a session nobody
 * could see. Without a typert gateway there is nothing to ask, and the table
 * alone is the truth available (empty values, no objection).
 */
async function requireSession(options: AdminHandlerOptions, sessionId: string): Promise<Record<string, unknown>> {
  let outcome: ProjectionOutcome
  try {
    outcome = await projectionOf(options, sessionId)
  } catch {
    throw new AdminError(502, 'gateway-unreachable', 'The session lookup failed')
  }
  if (outcome.kind === 'no-gateway') return {}
  if (outcome.kind === 'no-session') throw new AdminError(404, 'no-session', `no live session "${sessionId}"`)
  return outcome.values
}

function releaseObservation(observation: SessionObservationLike): void {
  const disposable = observation as Partial<Record<symbol, () => void>>
  disposable[Symbol.dispose]?.()
}

/**
 * Whether the session is a subagent child, judged off the DURABLE HEADER
 * first: `sessionQuery.observeSession` reads the live-or-persisted session's
 * immutable header (released immediately), and `origin === 'subagent'` is
 * authoritative — per dsh-session's `validateSessionHeader` that marker is
 * the one subagent signal, and a header WITHOUT it is an ordinary session
 * (top-level or fork), full stop.
 *
 * Why the header wins over the projection's `subagent` identity: a fork of a
 * subagent session REPLAYS the source's `subagent/descriptor` events, so the
 * projection would wrongly condemn an ordinary fork — while a child whose
 * descriptor turned corrupt projects null and would slip through.
 *
 * The projection identity stays as the fallback for compositions without
 * sessionQuery and for reads that fail (session gone between the two
 * lookups, unreadable log) — degraded knowledge beats none.
 */
async function isSubagentSession(
  options: AdminHandlerOptions,
  sessionId: string,
  projectionValues: Record<string, unknown>,
): Promise<boolean> {
  let query: SessionQueryLike | undefined
  try {
    query = options.sessionQuery?.()
  } catch {
    query = undefined
  }
  if (query !== undefined) {
    let observation: SessionObservationLike | undefined
    try {
      observation = await query.observeSession(sessionId)
    } catch {
      observation = undefined
    }
    if (observation !== undefined) {
      try {
        return observation.header?.origin === 'subagent'
      } finally {
        releaseObservation(observation)
      }
    }
  }
  return projectionValues.subagent !== null && typeof projectionValues.subagent === 'object'
}

interface SharesTitleCoordinator {
  getSummaryTitles: () => Promise<Map<string, string | null> | undefined>
  fallbackTitleOf: (sessionId: string) => Promise<string | null>
  invalidateSummaryList: () => void
}

/** Build one handler-scoped title coordinator (never shared across handler
 * instances). Shared queries use internal `AbortSignal.timeout` rather than
 * any caller's socket signal so one client closing never cancels peers. */
function createSharesTitleCoordinator(options: AdminHandlerOptions): SharesTitleCoordinator {
  let inFlightSummaryList: Promise<Map<string, string | null> | undefined> | undefined
  const inFlightFallbackTitles = new Map<string, Promise<string | null>>()
  let activeFallbacks = 0
  const fallbackWaiters: Array<() => void> = []

  function acquireFallbackSlot(): Promise<void> {
    if (activeFallbacks < MAX_TITLE_FALLBACK_CONCURRENCY) {
      activeFallbacks += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      fallbackWaiters.push(resolve)
    })
  }

  function releaseFallbackSlot(): void {
    const next = fallbackWaiters.shift()
    if (next !== undefined) {
      // Transfer slot ownership directly to the next waiter without decrementing
      // `activeFallbacks`, preventing same-tick arrivals from stealing a 4th slot.
      next()
      return
    }
    activeFallbacks = Math.max(0, activeFallbacks - 1)
  }

  function getSummaryTitles(): Promise<Map<string, string | null> | undefined> {
    if (inFlightSummaryList !== undefined) return inFlightSummaryList
    const gateway = typertGatewayOf(options)
    if (gateway === undefined) return Promise.resolve(undefined)
    let settled = false
    let current: Promise<Map<string, string | null> | undefined> | undefined
    current = (async () => {
      try {
        const result = await gateway.invoke(withPeer({
          namespace: 'session',
          method: 'list',
          args: { _request: {} },
          signal: AbortSignal.timeout(options.projectionTimeoutMs ?? PROJECTION_TIMEOUT_MS),
        }, options.getPeer))
        return extractSummaryTitles(result)
      } catch {
        return undefined
      } finally {
        settled = true
        if (current !== undefined && inFlightSummaryList === current) inFlightSummaryList = undefined
      }
    })()
    if (!settled) inFlightSummaryList = current
    return current
  }

  function fallbackTitleOf(sessionId: string): Promise<string | null> {
    const existing = inFlightFallbackTitles.get(sessionId)
    if (existing !== undefined) return existing
    const task = (async () => {
      await acquireFallbackSlot()
      try {
        return await titleOf(options, sessionId)
      } finally {
        inFlightFallbackTitles.delete(sessionId)
        releaseFallbackSlot()
      }
    })()
    inFlightFallbackTitles.set(sessionId, task)
    return task
  }

  function invalidateSummaryList(): void {
    inFlightSummaryList = undefined
  }

  return { getSummaryTitles, fallbackTitleOf, invalidateSummaryList }
}

async function respondShares(
  options: AdminHandlerOptions,
  coordinator: SharesTitleCoordinator,
  res: ServerResponse,
): Promise<void> {
  const store = options.store as ShareStore
  const viewerCount = options.viewerCount ?? (() => 0)
  const shares = store.list().map((entry) => {
    const remaining = store.remainingMs(entry.sessionId)
    return {
      sessionId: entry.sessionId,
      sharedAt: entry.sharedAt,
      lastActivityAt: entry.lastActivityAt,
      busy: entry.busy,
      remainingMs: remaining === Infinity ? null : remaining,
      viewers: viewerCount(entry.sessionId),
      title: null as string | null,
    }
  })
  if (shares.length === 0 || typertGatewayOf(options) === undefined) {
    responseJson(res, 200, { ok: true, shares })
    return
  }
  const summaryTitles = await coordinator.getSummaryTitles()
  const missingRows: typeof shares = []
  for (const row of shares) {
    if (summaryTitles?.has(row.sessionId)) {
      row.title = summaryTitles.get(row.sessionId) ?? null
    } else {
      missingRows.push(row)
    }
  }
  if (missingRows.length > 0) {
    await Promise.all(missingRows.map(async (row) => {
      row.title = await coordinator.fallbackTitleOf(row.sessionId)
    }))
  }
  responseJson(res, 200, { ok: true, shares })
}

/**
 * Build the admin route handler for one plugin row. The returned handler
 * owns the full response lifecycle of every request under
 * {@link ADMIN_ROUTE_PREFIX} and never throws.
 */
export function createAdminHandler(options: AdminHandlerOptions): AdminHandler {
  const sharesCoordinator = createSharesTitleCoordinator(options)
  return async (req, res) => {
    // Wall 1 first: DSH's own admission (webServer routes skip /api auth).
    const admission = options.admit(req)
    if ('rejection' in admission) {
      responseJson(res, admission.rejection, {
        ok: false,
        error: { code: admitRejectionCode(admission.rejection) },
      })
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const route = url.pathname
    const method = req.method ?? 'GET'
    try {
      if (route === ADMIN_STATUS_ROUTE) {
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        await respondStatus(options, req, res)
        return
      }
      if (route === ADMIN_SHARES_ROUTE) {
        // No table, no route: a composition that never built the share store
        // answers like any unknown admin path.
        if (options.store === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown admin route' } })
          return
        }
        if (method === 'GET') {
          await respondShares(options, sharesCoordinator, res)
          return
        }
        if (method === 'POST') {
          // The deliberate exception to the marker wall: the Web application
          // behind the gateway may toggle sharing, so a
          // via-gateway POST is NOT refused here. Same-origin still applies —
          // a forwarded request passes it because the gateway rewrites
          // Origin/Host onto the upstream origin.
          if (!sameOriginPost(req)) {
            responseJson(res, 403, {
              ok: false,
              error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
            })
            return
          }
          const body = await readJsonBody(req)
          const action = body.action
          if (typeof action !== 'string' || !SHARE_ACTIONS.has(action)) {
            responseJson(res, 400, {
              ok: false,
              error: { code: 'bad-action', message: `action must be one of ${[...SHARE_ACTIONS].join(', ')}` },
            })
            return
          }
          const store: ShareStore = options.store
          if (action === 'unshare-all') {
            store.unshareAll('manual')
            sharesCoordinator.invalidateSummaryList()
            if (store.getLastWriteError?.() !== undefined) {
              responseJson(res, 500, {
                ok: false,
                error: { code: 'persist-failed', message: 'The shares table could not be persisted' },
              })
              return
            }
            responseJson(res, 200, { ok: true })
            return
          }
          const sessionId = body.sessionId
          if (typeof sessionId !== 'string' || sessionId === '') {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
            return
          }
          if (action === 'share') {
            const values = await requireSession(options, sessionId)
            // Subagent children never enter the table — they inherit
            // reachability through the parent chain. Judged off the durable
            // header when sessionQuery is reachable (a fork of a subagent
            // replays the descriptor events, so the projection alone would
            // both over- and under-reject — see isSubagentSession).
            if (await isSubagentSession(options, sessionId, values)) {
              responseJson(res, 400, {
                ok: false,
                error: { code: 'subagent-session', message: 'subagent sessions are reachable through their parent and cannot be shared alone' },
              })
              return
            }
            store.share(sessionId)
            restoreBusy(store, options.listAgents ?? (() => []))
            sharesCoordinator.invalidateSummaryList()
            responseJson(res, 200, { ok: true })
            return
          }
          store.unshare(sessionId, 'manual')
          sharesCoordinator.invalidateSummaryList()
          responseJson(res, 200, { ok: true })
          return
        }
        res.setHeader('Allow', 'GET, POST')
        responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or POST' } })
        return
      }
      if (route === ADMIN_PLUGIN_BRIDGE_ROUTE) {
        // No registry, no route: a composition that never built the plugin
        // bridge answers like any unknown admin path.
        if (options.pluginBridge === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown admin route' } })
          return
        }
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        // Wall 2, the pair/action rule: this listing feeds a MANAGEMENT
        // surface (the consent toggles below it), so a request that arrived
        // through the gateway is refused — consent is granted on the server
        // machine, by its owner, period.
        if (req.headers['x-zen-remote-via'] !== undefined) {
          const isEn = options.getConfig().values.lang === 'en'
          responseJson(res, 403, {
            ok: false,
            error: {
              code: 'via-gateway',
              message: isEn ? 'Plugin bridge settings can only be modified on the server machine' : '插件桥设置只能在服务端本机操作',
            },
          })
          return
        }
        let consent: Record<string, boolean> = {}
        try {
          consent = options.pluginBridge.getConsent()
        } catch {
          consent = {}
        }
        const adapted = options.pluginBridge.adaptedPlugins?.() ?? new Set<string>()
        const plugins = options.pluginBridge.registry.list().map((declaration) => ({
          plugin: declaration.plugin,
          version: declaration.version,
          hasServerScope: declaration.routes.some((route) => route.scope === 'server'),
          consent: consent[declaration.plugin] === true,
          adapted: adapted.has(declaration.plugin),
        }))
        responseJson(res, 200, { ok: true, value: { plugins } })
        return
      }
      if (
        route === ADMIN_PAIR_ROUTE ||
        route === ADMIN_ACTION_ROUTE ||
        route === ADMIN_PUSH_TEST_ROUTE ||
        route === ADMIN_HOSTED_TICKET_ROUTE
      ) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        // Wall 2, BEFORE same-origin: a forwarded remote request presents as
        // same-origin (the gateway rewrites Origin/Host), so the marker is
        // the only signal that says "this did not start on this machine".
        if (req.headers['x-zen-remote-via'] !== undefined) {
          const isEn = options.getConfig().values.lang === 'en'
          responseJson(res, 403, {
            ok: false,
            error: {
              code: 'via-gateway',
              message: isEn ? 'Pairing and device management are only available on the server machine' : '配对与设备管理只能在服务端本机操作',
            },
          })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        if (route === ADMIN_PUSH_TEST_ROUTE) {
          await readJsonBody(req)
          await relay(options, 'POST', '/pwa/push/send', testPushPayload(options.getConfig().values.lang), res)
          return
        }
        const body = await readJsonBody(req)
        if (route === ADMIN_HOSTED_TICKET_ROUTE) {
          await relay(options, 'POST', '/lan-gate/hosted/preapproved-ticket', body, res)
          return
        }
        if (route === ADMIN_ACTION_ROUTE && (typeof body.action !== 'string' || !FORWARDABLE_ACTIONS.has(body.action))) {
          responseJson(res, 400, {
            ok: false,
            error: { code: 'bad-action', message: `action must be one of ${[...FORWARDABLE_ACTIONS].join(', ')}` },
          })
          return
        }
        await relay(options, 'POST', route === ADMIN_PAIR_ROUTE ? '/lan-gate/pair' : '/lan-gate/action', body, res)
        return
      }
      responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown admin route' } })
    } catch (error) {
      if (error instanceof AdminError) {
        responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
        return
      }
      responseJson(res, 500, { ok: false, error: { code: 'internal', message: 'The admin route failed' } })
    }
  }
}
