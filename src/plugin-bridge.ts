import { createHash } from 'node:crypto'
import { compareVersionDirection, olderSideOfDirection, sameMajorMinorTrack } from './compat-policy.js'
import { MAX_UPLOAD_BYTES } from './upload-limits.js'
import { isPlainObject } from './plain-object.js'
import type { BridgeAdapterDefinition } from './plugin-adapter-core.js'

/** Where a bridged route's caller supplies the session id. `'session'` — the
 * data is scoped to one session, forwarded after the server checks the share.
 * `'server'` — whole-machine data (e.g. every zcode task), which the server
 * owner must consent to per plugin (the `pluginBridgeConsent` row knob). */
export type BridgeScope = 'session' | 'server'

export const PLUGIN_BRIDGE_API_VERSION = 3

export const PLUGIN_BRIDGE_CAPABILITIES = [
  'server-locator',
  'rewrite-array-fields',
  'custom-headers',
  'header-timeout',
  'runtime-adapter-spi',
  'policy-spi',
] as const

export const BRIDGE_SAFE_RESPONSE_HEADERS = [
  'content-security-policy',
  'content-disposition',
  'etag',
  'last-modified',
  'accept-ranges',
  'content-range',
  'x-content-type-options',
  'referrer-policy',
  'retry-after',
  'vary',
] as const

export const BRIDGE_SAFE_REQUEST_HEADERS = [
  'last-event-id',
  'if-none-match',
  'if-modified-since',
] as const

export const MIN_ROUTE_HEADER_TIMEOUT_MS = 1_000
export const MAX_ROUTE_HEADER_TIMEOUT_MS = 300_000

const MAX_DECLARED_HEADERS = 16
const MAX_REWRITE_FIELD_SEGMENTS = 16
const CUSTOM_X_HEADER_PATTERN = /^x-[a-z0-9-]{1,62}$/u
const FORBIDDEN_SERVER_HEADER_PREFIXES = ['x-zen-remote-', 'x-zr-'] as const
const FORBIDDEN_REQUEST_HEADER_PREFIXES = [
  'x-zen-remote-',
  'x-zr-',
  'x-forwarded-',
  'x-real-ip',
  'x-envoy-',
  'x-cf-',
] as const
const BRIDGE_SAFE_RESPONSE_HEADER_SET: ReadonlySet<string> = new Set(BRIDGE_SAFE_RESPONSE_HEADERS)
const BRIDGE_SAFE_REQUEST_HEADER_SET: ReadonlySet<string> = new Set(BRIDGE_SAFE_REQUEST_HEADERS)

export function isValidServerLocatorHeaderName(name: unknown): name is string {
  if (typeof name !== 'string' || !CUSTOM_X_HEADER_PATTERN.test(name)) return false
  return !FORBIDDEN_SERVER_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
}

export function isValidBridgeRequestHeaderName(name: unknown): name is string {
  if (typeof name !== 'string') return false
  if (BRIDGE_SAFE_REQUEST_HEADER_SET.has(name)) return true
  if (!CUSTOM_X_HEADER_PATTERN.test(name)) return false
  return !FORBIDDEN_REQUEST_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
}

export function sanitizeForwardedHeaderValue(raw: string | string[] | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw === '' || /[\r\n\0]/u.test(raw)) return undefined
  return raw
}

/** The HTTP methods a bridged route may forward (PB-9). 2.1 accepted GET
 * only; the write methods arrived with the `methods` field. */
export const BRIDGE_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

export { MAX_UPLOAD_BYTES as MAX_ROUTE_BODY_BYTES }

/** The body cap a route gets when it declares none: 1 MiB. */
export const DEFAULT_ROUTE_BODY_BYTES = 1024 * 1024

/** The `fields` form of a route's `rewriteIds` (PB-25a): the DOT PATHS where
 * the response's NEWLY-CREATED session ids sit — ids a creation route mints
 * (`sidechat.start`'s `childId`), which were never in the request and so are
 * invisible to the value deep-scan. Each path walks objects only: segments
 * of `[A-Za-z0-9_-]`, non-empty, no wildcards, no numeric (array-index)
 * segments — array elements stay the value scan's business. */
export interface BridgeRewriteFields {
  fields: readonly string[]
}

/** A route's `rewriteIds` value: `true` — deep-scan the answer for the
 * request's own ids (the 2.4 echo shape) — or the {@link BridgeRewriteFields}
 * object, which adds the position-based rewrite on top. The two are
 * DIFFERENT declarations: each hashes its own way, and an old `true`
 * declaration's digest is bit-for-bit what it always was. */
export type BridgeRewriteIds = true | BridgeRewriteFields

/** Where a bridged route's caller supplies the session id — the `locator`
 * field (declaration-v2). The same three shapes as the adapter core's
 * `AdapterLocator`: `query` names the search parameter; `path-segment`
 * counts segments AFTER the declared path (a `prefix` route's variable
 * part); `json-body` names TOP-LEVEL fields of the parsed JSON request
 * body. A route without a locator keeps the 2.1 behavior: the session id
 * rides the query parameter named `sessionParam`. */
export type BridgeLocator =
  | { in: 'query'; name: string }
  | { in: 'path-segment'; index: number }
  | { in: 'json-body'; fields: string[] }
  | { in: 'server'; from: 'query' | 'header'; name: string }

/** One forwardable route as a plugin declares it. `sessionParam` names the
 * URL query parameter carrying the session id (default `'sessionId'`);
 * `stream` marks routes answered as an event stream rather than one JSON
 * body. `methods` (PB-9) lists the forwardable HTTP methods — uppercase
 * members of {@link BRIDGE_METHODS}, deduplicated and sorted at
 * normalization; omitted means `['GET']` (the 2.1 behavior). `maxBody`
 * (PB-9) caps the forwarded request body in bytes; omitted means
 * {@link DEFAULT_ROUTE_BODY_BYTES}. `upgrade` (PB-10) marks the route as a
 * WebSocket endpoint carried over the byte tunnel — GET-only, mutually
 * exclusive with `stream`.
 *
 * The four declaration-v2 fields: `locator` replaces the query-parameter
 * session-id convention with an explicit {@link BridgeLocator} (mutually
 * exclusive with `sessionParam`); `prefix: true` admits the route's
 * variable path tail (sub-paths under `path`) — required for a
 * `path-segment` locator, refused together with `upgrade` for now; `deny:
 * true` marks a route the sub-client refuses to serve from a REMOTE
 * session (local-only data); `rewriteIds` asks the sub-client to rewrite
 * real↔virtual session ids inside the JSON it forwards — `true` deep-scans
 * for the request's own ids, `{ fields }` additionally wraps the
 * NEWLY-CREATED ids sitting at the declared positions (PB-25a) — never
 * legal on a `stream` route, whose response is never buffered. */
export interface BridgeRoute {
  path: string
  scope: BridgeScope
  sessionParam?: string
  stream?: boolean
  methods?: readonly string[]
  maxBody?: number
  upgrade?: boolean
  locator?: BridgeLocator
  prefix?: boolean
  deny?: boolean
  rewriteIds?: BridgeRewriteIds
  headerTimeoutMs?: number
  responseHeaders?: readonly string[]
  requestHeaders?: readonly string[]
}

/** What a plugin hands `zenRemote.bridge(...)` — the raw, unvalidated shape. */
export interface BridgeDeclaration {
  plugin: string
  version: string
  routes: BridgeRoute[]
}

/** A route after validation: every scalar field filled, `methods`,
 * `maxBody` and `upgrade` present ONLY when the plugin declared them
 * explicitly — the distinction is load-bearing for the digest (see the
 * canonical form in {@link normalizeDeclaration}), while consumers read the
 * EFFECTIVE values through {@link routeMethodsOf} / {@link routeMaxBodyOf}
 * / {@link routeUpgradesOf}. The four declaration-v2 fields (`locator`,
 * `prefix`, `deny`, `rewriteIds`) follow the same explicit-only rule, and
 * each carries its own effective reader:
 * {@link routeLocatorOf} / {@link routePrefixOf} / {@link routeDeniesRemoteOf}
 * / {@link routeRewritesIdsOf} / {@link routeRewriteFieldsOf}. */
export interface NormalizedBridgeRoute {
  path: string
  scope: BridgeScope
  sessionParam: string
  stream: boolean
  methods: string[] | undefined
  maxBody: number | undefined
  upgrade: boolean | undefined
  /** Present only when declared — an ABSENT key (not a `locator: undefined`
   * key) keeps the digest-compatible shape and deep-equality of 2.1 routes. */
  locator?: BridgeLocator
  prefix?: true
  deny?: true
  rewriteIds?: BridgeRewriteIds
  headerTimeoutMs?: number
  responseHeaders?: readonly string[]
  requestHeaders?: readonly string[]
}

/** The effective upgrade mark of one normalized route. */
export function routeUpgradesOf(route: NormalizedBridgeRoute): boolean {
  return route.upgrade === true
}

/** The effective forwardable methods of one normalized route. */
export function routeMethodsOf(route: NormalizedBridgeRoute): string[] {
  return route.methods ?? ['GET']
}

/** The effective body cap of one normalized route, in bytes. */
export function routeMaxBodyOf(route: NormalizedBridgeRoute): number {
  return route.maxBody ?? DEFAULT_ROUTE_BODY_BYTES
}

/** The effective session-id locator of one normalized route. A route that
 * declared none keeps the 2.1 convention: the session id rides the query
 * parameter named by `sessionParam`. */
export function routeLocatorOf(route: NormalizedBridgeRoute): BridgeLocator {
  return route.locator ?? { in: 'query', name: route.sessionParam }
}

/** The effective prefix mark of one normalized route: does the route admit
 * its variable path tail (sub-paths under `path`)? */
export function routePrefixOf(route: NormalizedBridgeRoute): boolean {
  return route.prefix === true
}

/** The effective remote-deny mark of one normalized route: must this route
 * refuse to serve a REMOTE session (local-only data)? */
export function routeDeniesRemoteOf(route: NormalizedBridgeRoute): boolean {
  return route.deny === true
}

/** The effective id-rewrite mark of one normalized route: does the
 * sub-client rewrite real↔virtual session ids while forwarding? Both
 * `rewriteIds` forms enable it (`true` and `{ fields }` alike) — which form
 * decides only whether the POSITION rewrite joins the value scan. */
export function routeRewritesIdsOf(route: NormalizedBridgeRoute): boolean {
  return route.rewriteIds !== undefined
}

/** The declared field paths of a `{ fields }`-form `rewriteIds` route
 * (PB-25a) — where the response's NEWLY-CREATED session ids sit. `undefined`
 * for a `true` route and for a route without the field: the position
 * rewrite exists only when explicitly declared. */
export function routeRewriteFieldsOf(route: NormalizedBridgeRoute): readonly string[] | undefined {
  return typeof route.rewriteIds === 'object' ? route.rewriteIds.fields : undefined
}

export function routeHeaderTimeoutMsOf(route: NormalizedBridgeRoute): number | undefined {
  return route.headerTimeoutMs
}

export function routeResponseHeadersOf(route: NormalizedBridgeRoute): readonly string[] {
  return route.responseHeaders ?? []
}

export function routeRequestHeadersOf(route: NormalizedBridgeRoute): readonly string[] {
  return route.requestHeaders ?? []
}

export interface BridgePolicyContext {
  readonly plugin: string
  readonly version: string
  readonly scope: BridgeScope
  readonly method: string
  readonly path: string
  readonly sessionId?: string
  readonly device: string
  readonly adapted: boolean
  readonly upgrade: boolean
}

export type BridgePolicyVerdict =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string }

export type BridgePolicyEvaluator = (ctx: BridgePolicyContext) => BridgePolicyVerdict

export interface BridgePolicyRegistry {
  register(evaluator: BridgePolicyEvaluator): () => void
  evaluate(ctx: BridgePolicyContext): BridgePolicyVerdict
  count(): number
}

const HEADER_SAFE_REASON_PATTERN = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/u

export function isHeaderSafeBridgeReason(value: unknown): value is string {
  return typeof value === 'string' && HEADER_SAFE_REASON_PATTERN.test(value)
}

export function swallowThenable(value: unknown): boolean {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false
  }
  let thenFn: unknown
  try {
    thenFn = (value as { then?: unknown }).then
  } catch {
    return true
  }
  if (typeof thenFn !== 'function') return false
  try {
    const catchFn = (value as { catch?: unknown }).catch
    if (typeof catchFn === 'function') {
      (catchFn as (fn: () => void) => unknown).call(value, () => {})
    }
  } catch {
  }
  return true
}

export function evaluateBridgePolicy(
  evaluator: BridgePolicyEvaluator | undefined,
  ctx: BridgePolicyContext,
): BridgePolicyVerdict {
  if (evaluator === undefined) return { allow: true }
  let verdict: unknown
  try {
    verdict = evaluator(ctx)
  } catch {
    return { allow: false, reason: 'policy-error' }
  }
  if (swallowThenable(verdict)) {
    return { allow: false, reason: 'policy-error' }
  }
  if (!isPlainObject(verdict)) {
    return { allow: false, reason: 'policy-error' }
  }
  const proto = Object.getPrototypeOf(verdict)
  if (proto !== Object.prototype && proto !== null) {
    return { allow: false, reason: 'policy-error' }
  }
  let allow: unknown
  try {
    allow = verdict.allow
  } catch {
    return { allow: false, reason: 'policy-error' }
  }
  if (typeof allow !== 'boolean') {
    return { allow: false, reason: 'policy-error' }
  }
  if (allow) return { allow: true }
  let rawReason: unknown
  try {
    rawReason = verdict.reason
  } catch {
    return { allow: false, reason: 'policy-error' }
  }
  return { allow: false, reason: isHeaderSafeBridgeReason(rawReason) ? rawReason : 'policy-error' }
}

export function createBridgePolicyRegistry(): BridgePolicyRegistry {
  const entries = new Set<{ readonly fn: BridgePolicyEvaluator }>()
  return {
    register(evaluator) {
      if (typeof evaluator !== 'function') {
        throw new TypeError('bridge policy evaluator must be a function')
      }
      const entry = { fn: evaluator }
      entries.add(entry)
      return () => {
        entries.delete(entry)
      }
    },
    evaluate(ctx) {
      for (const entry of [...entries]) {
        const verdict = evaluateBridgePolicy(entry.fn, ctx)
        if (!verdict.allow) return verdict
      }
      return { allow: true }
    },
    count() {
      return entries.size
    },
  }
}

/** A declaration after validation: every route field filled, routes sorted
 * by path, and the 16-hex-char digest both ends will compare. */
export interface NormalizedDeclaration {
  plugin: string
  version: string
  routes: NormalizedBridgeRoute[]
  digest: string
  routeTableDigest?: string
  surfaceDigest?: string
  backendDigest?: string
  adapterCompat?: boolean
}

export type PluginBridgeCompatibility = 'exact' | 'patch-drift' | 'backend-identical'

export type PluginOlderSide = 'local' | 'server' | 'unknown'

export interface PluginCompatFields {
  adapterCompat?: boolean
  routeTableDigest?: string
  surfaceDigest?: string
  backendDigest?: string
}

export function pluginCompatFields(source: {
  readonly adapterCompat?: unknown
  readonly routeTableDigest?: unknown
  readonly surfaceDigest?: unknown
  readonly backendDigest?: unknown
}): PluginCompatFields {
  return {
    ...(source.adapterCompat === true ? { adapterCompat: true } : {}),
    ...(typeof source.routeTableDigest === 'string' ? { routeTableDigest: source.routeTableDigest } : {}),
    ...(typeof source.surfaceDigest === 'string' ? { surfaceDigest: source.surfaceDigest } : {}),
    ...(typeof source.backendDigest === 'string' ? { backendDigest: source.backendDigest } : {}),
  }
}

export interface PluginIdentityDescriptor {
  readonly version: string
  readonly digest: string
  readonly routeTableDigest?: string
  readonly surfaceDigest?: string
  readonly backendDigest?: string
  readonly adapterCompat?: boolean
}

export type PluginIdentityMatch =
  | { readonly ok: true; readonly compatibility: PluginBridgeCompatibility }
  | { readonly ok: false; readonly reason: 'version-mismatch' | 'declaration-mismatch' }

const HEX_16 = /^[0-9a-f]{16}$/u

export function matchPluginIdentity(
  local: PluginIdentityDescriptor,
  remote: PluginIdentityDescriptor,
): PluginIdentityMatch {
  if (local.version === remote.version) {
    return local.digest === remote.digest
      ? { ok: true, compatibility: 'exact' }
      : { ok: false, reason: 'declaration-mismatch' }
  }
  if (local.adapterCompat !== true || remote.adapterCompat !== true) {
    return { ok: false, reason: 'version-mismatch' }
  }
  if (
    typeof local.routeTableDigest !== 'string'
    || !HEX_16.test(local.routeTableDigest)
    || local.routeTableDigest !== remote.routeTableDigest
  ) {
    return { ok: false, reason: 'version-mismatch' }
  }
  const hasBackendMatch =
    typeof local.backendDigest === 'string'
    && HEX_16.test(local.backendDigest)
    && local.backendDigest === remote.backendDigest
  if (hasBackendMatch) {
    const anySurface = local.surfaceDigest !== undefined || remote.surfaceDigest !== undefined
    const surfaceOk =
      !anySurface
      || (typeof local.surfaceDigest === 'string'
        && HEX_16.test(local.surfaceDigest)
        && local.surfaceDigest === remote.surfaceDigest)
    if (surfaceOk) {
      return { ok: true, compatibility: 'backend-identical' }
    }
  }
  if (
    sameMajorMinorTrack(local.version, remote.version)
    && typeof local.surfaceDigest === 'string'
    && HEX_16.test(local.surfaceDigest)
    && local.surfaceDigest === remote.surfaceDigest
  ) {
    return { ok: true, compatibility: 'patch-drift' }
  }
  return { ok: false, reason: 'version-mismatch' }
}

const MAX_PLUGIN_LENGTH = 214

const MAX_ROUTES = 64

const PLUGIN_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u

export const SESSION_PARAM_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u

const REWRITE_FIELD_SEGMENT_PATTERN = /^(?:[A-Za-z0-9_-]+(?:\[\])*|(?:\[\])+)$/u

function fail(field: string, detail: string): never {
  throw new Error(`invalid bridge declaration, ${field}: ${detail}`)
}

/**
 * Validate one declaration and fold it into its comparable form.
 *
 * Route paths must be plain absolute paths (start with `/`, no `?`, `#`,
 * `..` or whitespace) and must stay off the two prefixes zen-remote does not
 * own: `/_dsh/` (the plugin's own surface) and `/api` (the host's shared
 * fetch channel) — bridging either would let a third plugin put words in the
 * host's mouth. The `/api` check is the literal string prefix, so a plugin
 * route like `/apifoo` is refused too; that overreach is deliberate, the
 * rule must stay trivially predictable on both ends.
 *
 * The digest is sha256 over a canonical JSON of `{plugin, version, routes}`
 * with a fixed key order, hex, first 16 characters — route ORDER is not part
 * of it (two ends listing the same routes in different orders still match),
 * any field VALUE is.
 * @throws with a field-naming message on any illegal shape.
 */
export function normalizeDeclaration(input: unknown): NormalizedDeclaration {
  if (!isPlainObject(input)) fail('declaration', 'expected an object')
  for (const key of Object.keys(input)) {
    if (key !== 'plugin' && key !== 'version' && key !== 'routes') fail(key, 'unknown field (typo guard)')
  }
  const { plugin, version, routes } = input
  if (typeof plugin !== 'string' || plugin === '') fail('plugin', 'must be a non-empty string')
  if (plugin.length > MAX_PLUGIN_LENGTH) fail('plugin', `longer than ${MAX_PLUGIN_LENGTH} characters`)
  if (!PLUGIN_PATTERN.test(plugin)) fail('plugin', `"${plugin}" is not an npm package name`)
  if (typeof version !== 'string' || version.trim() === '') fail('version', 'must be a non-empty string')
  if (!Array.isArray(routes) || routes.length === 0) fail('routes', 'must be a non-empty array')
  if (routes.length > MAX_ROUTES) fail('routes', `${routes.length} routes exceeds the ${MAX_ROUTES} cap`)

  const seen = new Set<string>()
  const normalizedRoutes = routes.map((route, index): NormalizedBridgeRoute => {
    if (!isPlainObject(route)) fail(`routes[${index}]`, 'expected an object')
    for (const key of Object.keys(route)) {
      if (
        key !== 'path'
        && key !== 'scope'
        && key !== 'sessionParam'
        && key !== 'stream'
        && key !== 'methods'
        && key !== 'maxBody'
        && key !== 'upgrade'
        && key !== 'locator'
        && key !== 'prefix'
        && key !== 'deny'
        && key !== 'rewriteIds'
        && key !== 'headerTimeoutMs'
        && key !== 'responseHeaders'
        && key !== 'requestHeaders'
      ) {
        fail(`routes[${index}].${key}`, 'unknown field (typo guard)')
      }
    }
    const {
      path,
      scope,
      sessionParam,
      stream,
      methods,
      maxBody,
      upgrade,
      locator,
      prefix,
      deny,
      rewriteIds,
      headerTimeoutMs,
      responseHeaders,
      requestHeaders,
    } = route
    if (typeof path !== 'string' || path === '') fail(`routes[${index}].path`, 'must be a non-empty string')
    if (!path.startsWith('/')) fail(`routes[${index}].path`, `"${path}" must start with "/"`)
    if (path.includes('?')) fail(`routes[${index}].path`, `"${path}" must not contain "?"`)
    if (path.includes('#')) fail(`routes[${index}].path`, `"${path}" must not contain "#"`)
    if (path.includes('..')) fail(`routes[${index}].path`, `"${path}" must not contain ".."`)
    if (/\s/u.test(path)) fail(`routes[${index}].path`, `"${path}" must not contain whitespace`)
    if (path.startsWith('/_dsh/') || path.startsWith('/api')) {
      fail(`routes[${index}].path`, `"${path}" starts with a host-owned prefix (/_dsh/ or /api) and cannot be bridged`)
    }
    if (scope !== 'session' && scope !== 'server') {
      fail(`routes[${index}].scope`, 'must be "session" or "server"')
    }
    const param = sessionParam === undefined ? 'sessionId' : sessionParam
    if (typeof param !== 'string' || !SESSION_PARAM_PATTERN.test(param)) {
      fail(`routes[${index}].sessionParam`, `"${String(param)}" must match ${SESSION_PARAM_PATTERN.source}`)
    }
    const streamFlag = stream === undefined ? false : stream
    if (typeof streamFlag !== 'boolean') fail(`routes[${index}].stream`, 'must be a boolean')
    if (seen.has(path)) fail(`routes[${index}].path`, `duplicate path "${path}"`)
    seen.add(path)
    let normalizedMethods: string[] | undefined
    if (methods !== undefined) {
      if (!Array.isArray(methods) || methods.length === 0) {
        fail(`routes[${index}].methods`, 'must be a non-empty array of HTTP methods')
      }
      const upper: string[] = []
      for (const entry of methods) {
        if (typeof entry !== 'string' || !(BRIDGE_METHODS as readonly string[]).includes(entry)) {
          fail(`routes[${index}].methods`, `${JSON.stringify(entry ?? null)} is not one of ${BRIDGE_METHODS.join(', ')}`)
        }
        if (!upper.includes(entry)) upper.push(entry)
      }
      upper.sort()
      normalizedMethods = upper
    }
    let normalizedMaxBody: number | undefined
    if (maxBody !== undefined) {
      if (typeof maxBody !== 'number' || !Number.isInteger(maxBody) || maxBody <= 0 || maxBody > MAX_UPLOAD_BYTES) {
        fail(`routes[${index}].maxBody`, `must be a positive integer up to ${MAX_UPLOAD_BYTES}`)
      }
      normalizedMaxBody = maxBody
    }
    let normalizedPrefix: true | undefined
    if (prefix !== undefined) {
      if (prefix !== true) fail(`routes[${index}].prefix`, 'must be true or omitted')
      normalizedPrefix = true
    }
    let normalizedUpgrade: boolean | undefined
    if (upgrade !== undefined) {
      if (upgrade !== true) fail(`routes[${index}].upgrade`, 'must be true or omitted')
      if (streamFlag) fail(`routes[${index}].upgrade`, 'cannot be combined with stream')
      if (normalizedMethods !== undefined && normalizedMethods.some((entry) => entry !== 'GET')) {
        fail(`routes[${index}].upgrade`, 'upgrade routes are GET-only')
      }
      if (normalizedPrefix === true) {
        fail(`routes[${index}].prefix`, 'cannot be combined with upgrade — a WebSocket tunnel over a prefix route is left for when a need shows up')
      }
      normalizedUpgrade = true
    }
    let normalizedLocator: BridgeLocator | undefined
    if (locator !== undefined) {
      if (sessionParam !== undefined) {
        fail(`routes[${index}].locator`, 'cannot be combined with sessionParam — a route locates its session id one way')
      }
      if (!isPlainObject(locator)) fail(`routes[${index}].locator`, 'expected an object')
      if (locator.in === 'query') {
        if (typeof locator.name !== 'string' || !SESSION_PARAM_PATTERN.test(locator.name)) {
          fail(`routes[${index}].locator.name`, `"${String(locator.name)}" must match ${SESSION_PARAM_PATTERN.source}`)
        }
        normalizedLocator = { in: 'query', name: locator.name }
      } else if (locator.in === 'path-segment') {
        if (typeof locator.index !== 'number' || !Number.isInteger(locator.index) || locator.index < 0) {
          fail(`routes[${index}].locator.index`, 'must be a non-negative integer')
        }
        if (normalizedPrefix !== true) {
          fail(`routes[${index}].locator`, 'path-segment locating needs prefix: true (the id lives in the variable tail only a prefix route admits)')
        }
        normalizedLocator = { in: 'path-segment', index: locator.index }
      } else if (locator.in === 'json-body') {
        if (!Array.isArray(locator.fields) || locator.fields.length === 0 || locator.fields.some((entry) => typeof entry !== 'string' || entry === '')) {
          fail(`routes[${index}].locator.fields`, 'must be a non-empty array of field names')
        }
        normalizedLocator = { in: 'json-body', fields: [...locator.fields] }
      } else if (locator.in === 'server') {
        if (scope !== 'server') {
          fail(`routes[${index}].locator`, 'server locator is only allowed when scope is "server"')
        }
        if (locator.from !== 'query' && locator.from !== 'header') {
          fail(`routes[${index}].locator.from`, 'must be "query" or "header"')
        }
        if (locator.from === 'query') {
          if (typeof locator.name !== 'string' || !SESSION_PARAM_PATTERN.test(locator.name)) {
            fail(`routes[${index}].locator.name`, `"${String(locator.name)}" must match ${SESSION_PARAM_PATTERN.source}`)
          }
        } else {
          if (!isValidServerLocatorHeaderName(locator.name)) {
            fail(`routes[${index}].locator.name`, `"${String(locator.name)}" must be a lowercase x-* header name not starting with x-zen-remote- or x-zr-`)
          }
          if (normalizedUpgrade === true) {
            fail(`routes[${index}].locator`, 'server header locator cannot be combined with upgrade')
          }
        }
        normalizedLocator = { in: 'server', from: locator.from, name: locator.name }
      } else {
        fail(`routes[${index}].locator.in`, 'must be "query", "path-segment", "json-body" or "server"')
      }
    }
    let normalizedDeny: true | undefined
    if (deny !== undefined) {
      if (deny !== true) fail(`routes[${index}].deny`, 'must be true or omitted')
      normalizedDeny = true
    }
    let normalizedRewriteIds: BridgeRewriteIds | undefined
    if (rewriteIds !== undefined) {
      if (rewriteIds === true) {
        normalizedRewriteIds = true
      } else if (isPlainObject(rewriteIds)) {
        for (const key of Object.keys(rewriteIds)) {
          if (key !== 'fields') fail(`routes[${index}].rewriteIds.${key}`, 'unknown field (typo guard)')
        }
        const { fields } = rewriteIds
        if (!Array.isArray(fields) || fields.length === 0 || fields.some((entry) => typeof entry !== 'string')) {
          fail(`routes[${index}].rewriteIds.fields`, 'must be a non-empty array of dot paths')
        }
        for (const entry of fields as string[]) {
          const segments = entry.split('.')
          if (segments.length < 1 || segments.length > MAX_REWRITE_FIELD_SEGMENTS) {
            fail(`routes[${index}].rewriteIds.fields`, `"${entry}" must have between 1 and ${MAX_REWRITE_FIELD_SEGMENTS} dot segments`)
          }
          let totalArrayDepth = 0
          for (const segment of segments) {
            if (!REWRITE_FIELD_SEGMENT_PATTERN.test(segment)) {
              fail(`routes[${index}].rewriteIds.fields`, `"${entry}" must contain segments matching [A-Za-z0-9_-] with optional trailing []`)
            }
            const bracketSuffix = segment.match(/(?:\[\])+$/u)?.[0]
            if (bracketSuffix !== undefined) {
              totalArrayDepth += bracketSuffix.length / 2
            }
            const baseKey = segment.replace(/(?:\[\])+$/u, '')
            if (baseKey !== '' && /^\d+$/u.test(baseKey)) {
              fail(`routes[${index}].rewriteIds.fields`, `"${entry}" must not carry a numeric array index segment`)
            }
          }
          if (totalArrayDepth > MAX_REWRITE_FIELD_SEGMENTS) {
            fail(`routes[${index}].rewriteIds.fields`, `"${entry}" exceeds the maximum array nesting depth of ${MAX_REWRITE_FIELD_SEGMENTS}`)
          }
        }
        normalizedRewriteIds = { fields: [...fields] }
      } else {
        fail(`routes[${index}].rewriteIds`, 'must be true, { fields: [...] } or omitted')
      }
      if (streamFlag) fail(`routes[${index}].rewriteIds`, 'cannot be combined with stream — a streaming response is never buffered, so there are no ids to rewrite')
    }
    let normalizedHeaderTimeoutMs: number | undefined
    if (headerTimeoutMs !== undefined) {
      if (
        typeof headerTimeoutMs !== 'number'
        || !Number.isInteger(headerTimeoutMs)
        || headerTimeoutMs < MIN_ROUTE_HEADER_TIMEOUT_MS
        || headerTimeoutMs > MAX_ROUTE_HEADER_TIMEOUT_MS
      ) {
        fail(`routes[${index}].headerTimeoutMs`, `must be an integer between ${MIN_ROUTE_HEADER_TIMEOUT_MS} and ${MAX_ROUTE_HEADER_TIMEOUT_MS}`)
      }
      normalizedHeaderTimeoutMs = headerTimeoutMs
    }
    let normalizedResponseHeaders: string[] | undefined
    if (responseHeaders !== undefined) {
      if (!Array.isArray(responseHeaders) || responseHeaders.length === 0 || responseHeaders.length > MAX_DECLARED_HEADERS) {
        fail(`routes[${index}].responseHeaders`, `must be a non-empty array of at most ${MAX_DECLARED_HEADERS} safe response headers`)
      }
      const deduped = new Set<string>()
      for (const entry of responseHeaders) {
        if (typeof entry !== 'string' || !BRIDGE_SAFE_RESPONSE_HEADER_SET.has(entry)) {
          fail(`routes[${index}].responseHeaders`, `${JSON.stringify(entry ?? null)} is not an allowed lowercase safe response header`)
        }
        deduped.add(entry)
      }
      normalizedResponseHeaders = [...deduped].sort()
    }
    let normalizedRequestHeaders: string[] | undefined
    if (requestHeaders !== undefined) {
      if (!Array.isArray(requestHeaders) || requestHeaders.length === 0 || requestHeaders.length > MAX_DECLARED_HEADERS) {
        fail(`routes[${index}].requestHeaders`, `must be a non-empty array of at most ${MAX_DECLARED_HEADERS} safe request headers`)
      }
      const deduped = new Set<string>()
      for (const entry of requestHeaders) {
        if (!isValidBridgeRequestHeaderName(entry)) {
          fail(`routes[${index}].requestHeaders`, `${JSON.stringify(entry ?? null)} is not an allowed lowercase request header`)
        }
        deduped.add(entry)
      }
      normalizedRequestHeaders = [...deduped].sort()
    }
    if (
      normalizedLocator?.in === 'server'
      && normalizedLocator.from === 'header'
      && normalizedRequestHeaders !== undefined
      && normalizedRequestHeaders.includes(normalizedLocator.name)
    ) {
      fail(
        `routes[${index}].requestHeaders`,
        `cannot include server locator header "${normalizedLocator.name}" (locator headers are stripped before loopback)`,
      )
    }
    return {
      path,
      scope,
      sessionParam: param,
      stream: streamFlag,
      methods: normalizedMethods,
      maxBody: normalizedMaxBody,
      upgrade: normalizedUpgrade,
      ...(normalizedLocator !== undefined && { locator: normalizedLocator }),
      ...(normalizedPrefix && { prefix: normalizedPrefix }),
      ...(normalizedDeny && { deny: normalizedDeny }),
      ...(normalizedRewriteIds && { rewriteIds: normalizedRewriteIds }),
      ...(normalizedHeaderTimeoutMs !== undefined && { headerTimeoutMs: normalizedHeaderTimeoutMs }),
      ...(normalizedResponseHeaders !== undefined && { responseHeaders: normalizedResponseHeaders }),
      ...(normalizedRequestHeaders !== undefined && { requestHeaders: normalizedRequestHeaders }),
    }
  })
  normalizedRoutes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const canonical = JSON.stringify({
    plugin,
    version,
    routes: normalizedRoutes.map((route) => {
      const entry: Record<string, unknown> = {
        path: route.path,
        scope: route.scope,
        sessionParam: route.sessionParam,
        stream: route.stream,
      }
      if (route.methods !== undefined) entry.methods = route.methods
      if (route.maxBody !== undefined) entry.maxBody = route.maxBody
      if (route.upgrade !== undefined) entry.upgrade = route.upgrade
      if (route.locator !== undefined) entry.locator = route.locator
      if (route.prefix !== undefined) entry.prefix = route.prefix
      if (route.deny !== undefined) entry.deny = route.deny
      if (route.rewriteIds !== undefined) entry.rewriteIds = route.rewriteIds
      if (route.responseHeaders !== undefined) entry.responseHeaders = route.responseHeaders
      if (route.requestHeaders !== undefined) entry.requestHeaders = route.requestHeaders
      return entry
    }),
  })
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)
  return { plugin, version, routes: normalizedRoutes, digest }
}

export type RuntimeBridgeAdapter = Omit<BridgeAdapterDefinition, 'defaultConsent'> & {
  readonly defaultConsent?: false
}

export interface RemotePeerSnapshot {
  readonly serverId: string
  readonly displayName: string
  readonly online: boolean
  readonly dshVersion?: string
  readonly capabilities: readonly string[]
  readonly bridge?: BridgeStatus
}

export interface PeerBridgeStatusSnapshot extends BridgeStatus {
  readonly serverId: string
  readonly displayName: string
  readonly online: boolean
}

export interface ZenRemoteVirtualIdHelpers {
  isVirtual(value: unknown): value is string
  toVirtual(serverId: string, id: string): string
  fromVirtual(value: unknown): { serverId: string; id: string } | undefined
}

/** The service provided on the row context as `zenRemote`, both roles. Other
 * plugins reach it with `ctx.inject(['zenRemote'], (c) => …)`; when
 * zen-remote is not installed the inject never fires, so dependents need no
 * conditional code. Exported as a TYPE only — no Context augmentation, so
 * nothing here leaks into compositions without this plugin. */
export interface ZenRemoteService {
  /** Register this process's bridge declaration. Throws on an illegal
   * declaration (nothing is registered); on success returns the dispose that
   * removes exactly this registration. */
  bridge(declaration: BridgeDeclaration): () => void
  readonly apiVersion: number
  readonly capabilities: readonly string[]
  listPeers(plugin?: string): readonly RemotePeerSnapshot[]
  getBridgeStatus(plugin: string, serverId?: string): readonly PeerBridgeStatusSnapshot[]
  onPeersChange(listener: () => void): () => void
  readonly virtualId: ZenRemoteVirtualIdHelpers
  registerAdapter(adapter: RuntimeBridgeAdapter): () => void
  registerPolicy(evaluator: BridgePolicyEvaluator): () => void
}

/** How `register` reports a same-plugin overwrite. Injectable so tests (and
 * src/index.ts, via the context logger) can observe it; absent = silent. */
export interface CreateBridgeRegistryOptions {
  warn?: (message: string) => void
}

/** The per-process declaration table behind the `zenRemote` service. */
export interface BridgeRegistry {
  /** Validate and record one declaration (throws pass through, nothing is
   * registered). A same-plugin registration REPLACES the earlier one and
   * reports through `warn`. The returned dispose removes only the
   * registration it came from — after an overwrite the STALE dispose is a
   * no-op and must not remove the replacement. */
  register(input: unknown): () => void
  /** Record an ALREADY-normalized declaration verbatim — no validation, no
   * re-digest (PB-11). This is the adapter registration door: an adapter
   * arrives with its own digest (over its route table, locator included)
   * and its own normalized routes, shapes the cooperative validator cannot
   * produce. The same-plugin replace/report/dispose semantics of
   * {@link register} apply unchanged — which is exactly the yielding rule:
   * a plugin's own later `zenRemote.bridge(...)` call replaces the adapter's
   * entry and a warn notes the takeover. */
  registerNormalized(normalized: NormalizedDeclaration): () => void
  /** All live declarations, sorted by plugin name. */
  list(): NormalizedDeclaration[]
  get(plugin: string): NormalizedDeclaration | undefined
  /** Fires once per successful register and per effective removal (an
   * overwritten stale dispose fires nothing). Returns the unsubscribe. */
  onChange(listener: () => void): () => void
}

/**
 * Create the registry one DSH process (one plugin row) owns.
 *
 * Overwrite bookkeeping is identity-based, not flag-based: each dispose
 * closes over the exact declaration object it registered and only deletes
 * the table entry while it is STILL that object — a stale dispose meeting a
 * newer registration finds someone else's identity and does nothing.
 */
export function createBridgeRegistry(options: CreateBridgeRegistryOptions = {}): BridgeRegistry {
  const byPlugin = new Map<string, NormalizedDeclaration>()
  const listeners = new Set<() => void>()
  const warn = options.warn
  const emit = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        warn?.(`a zenRemote onChange listener failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return {
    register(input) {
      const normalized = normalizeDeclaration(input)
      const replaced = byPlugin.has(normalized.plugin)
      byPlugin.set(normalized.plugin, normalized)
      if (replaced) warn?.(`plugin "${normalized.plugin}" re-registered its bridge declaration; the earlier one was replaced`)
      emit()
      return () => {
        if (byPlugin.get(normalized.plugin) !== normalized) return
        byPlugin.delete(normalized.plugin)
        emit()
      }
    },
    registerNormalized(normalized) {
      const replaced = byPlugin.has(normalized.plugin)
      byPlugin.set(normalized.plugin, normalized)
      if (replaced) warn?.(`plugin "${normalized.plugin}" re-registered its bridge entry; the earlier one was replaced`)
      emit()
      return () => {
        if (byPlugin.get(normalized.plugin) !== normalized) return
        byPlugin.delete(normalized.plugin)
        emit()
      }
    },
    list() {
      return [...byPlugin.values()].sort((a, b) => (a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : 0))
    },
    get(plugin) {
      return byPlugin.get(plugin)
    },
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/** Why a plugin is NOT bridged. The order of the cases below is the order
 * {@link compareBridges} judges them in. */
export type BridgeReason =
  | 'not-on-server'
  | 'version-mismatch'
  | 'declaration-mismatch'
  | 'consent-off'
  | 'offline'
  | 'server-too-old'

/** One plugin's bridge verdict on this device. */
export interface BridgeStatus {
  plugin: string
  bridged: boolean
  reason?: BridgeReason
  localVersion: string
  serverVersion?: string
  compatibility?: 'patch-drift' | 'backend-identical'
  olderSide?: PluginOlderSide
}

/** What the server reports about one plugin at handshake time (a later task
 * carries it in the relay handshake). `serverScopeConsent` records whether
 * the server owner consented to this plugin's whole-machine-data routes. */
export interface ServerPluginEntry {
  version: string
  digest: string
  serverScopeConsent: boolean
  routeTableDigest?: string
  surfaceDigest?: string
  backendDigest?: string
  adapterCompat?: boolean
}

/**
 * Compare the local registry against the server's handshake table — one
 * {@link BridgeStatus} per LOCAL declaration, in the input order.
 *
 * Judged in this order, first hit wins: offline → the server predates the
 * plugins handshake field (`undefined`, so nothing can match) → the plugin
 * is absent server-side → identity check via {@link matchPluginIdentity}
 * (version/digest mismatch) → a `scope:'server'` route without the server
 * owner's consent → bridged.
 *
 * Consent is judged `!== true` on purpose, not `=== false`: an entry without
 * the field (an older server that learned the field later) means UNKNOWN
 * consent, and whole-machine data must stay home until the server says yes.
 */
export function compareBridges(
  local: NormalizedDeclaration[],
  server: Record<string, ServerPluginEntry> | undefined,
  online: boolean,
): BridgeStatus[] {
  return local.map((declaration): BridgeStatus => {
    const localStatus: BridgeStatus = { plugin: declaration.plugin, bridged: false, localVersion: declaration.version }
    if (!online) return { ...localStatus, reason: 'offline' }
    if (server === undefined) return { ...localStatus, reason: 'server-too-old' }
    const entry: unknown = server[declaration.plugin]
    if (typeof entry !== 'object' || entry === null) return { ...localStatus, reason: 'not-on-server' }
    const record = entry as Partial<ServerPluginEntry>
    const serverVersion = typeof record.version === 'string' ? record.version : undefined
    if (serverVersion === undefined || typeof record.digest !== 'string') {
      if (serverVersion !== declaration.version) return { ...localStatus, reason: 'version-mismatch', serverVersion }
      return { ...localStatus, reason: 'declaration-mismatch', serverVersion }
    }
    const remoteDescriptor: PluginIdentityDescriptor = {
      version: serverVersion,
      digest: record.digest,
      ...pluginCompatFields(record),
    }
    const match = matchPluginIdentity(declaration, remoteDescriptor)
    if (!match.ok) return { ...localStatus, reason: match.reason, serverVersion }
    const hasServerScopeRoute = declaration.routes.some((route) => route.scope === 'server')
    if (hasServerScopeRoute && record.serverScopeConsent !== true) {
      return { ...localStatus, reason: 'consent-off', serverVersion }
    }
    if (match.compatibility === 'exact') {
      return { plugin: declaration.plugin, bridged: true, localVersion: declaration.version, serverVersion }
    }
    const olderSide: PluginOlderSide = olderSideOfDirection(
      compareVersionDirection(declaration.version, serverVersion),
    )
    return {
      plugin: declaration.plugin,
      bridged: true,
      localVersion: declaration.version,
      serverVersion,
      compatibility: match.compatibility,
      olderSide,
    }
  })
}
