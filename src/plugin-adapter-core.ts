/**
 * The plugin bridge's adapter core (PB-11) — the framework half of the
 * pluggable adapters. A cooperative plugin registers its OWN bridge
 * declaration (PB-1); an adapter is zen-remote-internal code, written
 * against one third-party plugin's EXACT version, that locates the session
 * ids in that plugin's requests and rewrites them both ways (GLOSSARY:
 * 适配器). This module owns everything the framework needs to run one:
 * the route/locator shapes, their validation, the locate → classify →
 * rewrite pipeline, and the digest the adapter registers under.
 *
 * Deliberately OUTSIDE `src/adapters/`: the pluggability contract
 * (test/adapters-pluggable.test.cjs) is that deleting that directory breaks
 * ONLY the wiring import in src/index.ts. The adapter-author face — the
 * `BridgeAdapter` interface — lives in `src/adapters/types.ts` ON TOP of
 * the shapes defined here (it re-exports them), so the framework never
 * imports a single thing from `src/adapters/`.
 *
 * Pure logic: no DSH, no I/O. The id semantics ride src/virtual-id.ts —
 * a request counts as REMOTE exactly when every id the route's locator
 * finds is a `zr~` virtual id, and the rewrite swaps each for its real
 * half before the request leaves for the relay (docs/adr/0001: the
 * sub-client never lets a remote session's request reach a local plugin).
 */

import { createHash } from 'node:crypto'
import { isVirtual, fromVirtual } from './virtual-id.js'
import { MAX_UPLOAD_BYTES } from './upload-limits.js'
import type { BridgeLocator, NormalizedBridgeRoute, NormalizedDeclaration } from './plugin-bridge.js'
import {
  BRIDGE_METHODS,
  DEFAULT_ROUTE_BODY_BYTES,
  SESSION_PARAM_PATTERN,
  isHeaderSafeBridgeReason,
  isValidBridgeRequestHeaderName,
  isValidServerLocatorHeaderName,
  sanitizeForwardedHeaderValue,
  swallowThenable,
} from './plugin-bridge.js'
import { isPlainObject } from './plain-object.js'
import { TELEMETRY_ERROR_CODES, type TelemetryErrorCode } from './telemetry/schema.js'

export { fromVirtual, isValidBridgeRequestHeaderName, sanitizeForwardedHeaderValue }
export type { TelemetryErrorCode }

/** One via-gateway HTTP refusal rule declared by an adapter. Evaluated by
 * `createRemoteConnectionGuard` on requests arriving with `x-zen-remote-via`.
 * Never enters the adapter route-table digest. */
export interface ViaGatewayRefusalRule {
  path: string
  match?: 'exact' | 'prefix'
  methods?: readonly string[]
  status?: number
}

/** Where a route's session id lives in a request (`AdapterRoute.locator`).
 * `query` names the search parameter; `path-segment` counts segments AFTER
 * the declared path (a `prefix` route's variable part, already decoded once
 * off the wire); `json-body` names TOP-LEVEL fields of the parsed JSON
 * request body — every one of those fields that is present counts. */
export type AdapterLocator =
  | { in: 'query'; name: string }
  | { in: 'path-segment'; index: number }
  | { in: 'json-body'; fields: readonly string[] }
  | { in: 'server'; from: 'query' | 'header'; name: string }

/** One adapter route as the adapter declares it. `match: 'prefix'` hits
 * `pathname === path || pathname.startsWith(path + '/')` on the RAW
 * undecoded pathname; `exact` is the equality alone. `local: true` marks a
 * path that stays on the sub-client's own machine forever (static assets
 * and the like) — it never forwards, in either direction.
 *
 * `deny` (optional) answers a reason string for requests that must refuse
 * BEFORE any id locating happens — the better-sidebar adapter uses it to
 * refuse `open.external` when the browser's CURRENT session is a remote
 * one (the request itself carries no session field, so the classify step
 * would otherwise read it as local) and the side-chat methods wholesale.
 * A `deny` hit answers the bridge's uniform 503 with that reason; returning
 * `undefined` falls through to the normal classify.
 *
 * `requiresSurface` (optional, PB-27) marks a route that exists only in ONE
 * or more wire-surface generations of the plugin: a 16-hex surface digest or
 * a non-empty list of unique 16-hex digests. The wiring extracts the INSTALLED
 * build's digest even for listed versions when any route declares this field; a
 * route whose digest does not match the installed build is DROPPED before the
 * route table is folded and digested. That is what keeps the older
 * generations' digests byte-identical to what a zen-remote without the
 * route would compute — adding a generation's routes must never alter the
 * bridging contract of the generations that do not serve them (the mixed-
 * version matrix compares adapter digests across machines). */
export interface AdapterRoute {
  path: string
  match: 'exact' | 'prefix'
  methods?: readonly string[]
  maxBody?: number
  stream?: boolean
  upgrade?: boolean
  locator: AdapterLocator
  local?: boolean
  requiresSurface?: string | readonly string[]
  deny?: (info: { pathname: string; method: string; currentSessionId: string | undefined; panelHint?: string }) => string | undefined
}

/** One adapter route after validation: every scalar filled with its
 * EFFECTIVE value (the adapters have no legacy-digest constraint, so
 * unlike the cooperative {@link NormalizedBridgeRoute} the canonical form
 * always carries the defaults). `deny` rides along by reference — a
 * function cannot enter the digest, and it is client-half logic the
 * server never needs. */
export interface NormalizedAdapterRoute {
  path: string
  match: 'exact' | 'prefix'
  methods: string[]
  maxBody: number
  stream: boolean
  upgrade: boolean
  locator: AdapterLocator
  local: boolean
  /** The generation gate the route declared, kept on the normalized form so
   * diagnostics can tell a dropped route apart from an undeclared one. It
   * never enters the route-table digest: by the time the digest is computed
   * the non-matching routes have already been dropped, and a matching one is
   * exactly the route its generation serves. */
  requiresSurface?: string | readonly string[]
  deny?: AdapterRoute['deny']
}

/** The two hook faces an adapter may implement (both optional — an adapter
 * that only relocates ids needs neither). `client.request` runs on the
 * sub-client AFTER the ids are rewritten to their real halves and can
 * refuse the forward outright or swap the parsed JSON body;
 * `client.response` runs on the sub-client on a JSON answer and returns
 * the rewritten body (real ids back to virtual form). `server.request`
 * runs on the main server before the loopback and can strip fields (e.g.
 * a `cwd`) the local machine must not receive. */
export interface AdapterRequestContext {
  method: string
  /** The full request pathname (RAW, undecoded) — a prefix route's
   * tail segment is where better-sidebar carries its API method name. */
  pathname: string
  /** The matched route, as declared. */
  route: AdapterRoute
  /** The request's query, ids already in their REAL form. */
  query: URLSearchParams
  /** The parsed JSON request body when the route locates in the body and a
   * body arrived; `undefined` otherwise. */
  body: unknown
}

/** The verdict of a request hook: allow (optionally replacing the JSON
 * body and/or the query — the better-sidebar adapter strips the `cwd`
 * query field of the file/upload routes so the backend resolves it from
 * the session), or refuse with a reason — the refusal travels the bridge's
 * uniform 503 shape on the client half, a 403 on the server half.
 * `headerTimeoutMs` (client half only, PB-27) overrides the relay's
 * header-wait budget for THIS forward: the one better-sidebar consumer is
 * `selection.translate`, whose upstream answer lands only after the model
 * finishes (up to ~90 s) — far past the relay's plain 15 s. A timeout is
 * a per-call performance fact, not wire shape: it never enters the
 * route-table digest, and caller cancellation rides the request's own
 * signal exactly as before. */
export type AdapterVerdict =
  | { allow: true; body?: unknown; query?: URLSearchParams; headerTimeoutMs?: number }
  | { allow: false; reason: string }

/** The context of `client.response`: the parsed JSON answer plus the
 * virtualizer for this device — an adapter maps server-real session ids
 * back to THIS sub-client's virtual form with it. `pathname` names the
 * request the answer belongs to (better-sidebar's response rewriting is
 * per API method). */
export interface AdapterResponseContext {
  status: number
  pathname: string
  body: unknown
  /** Wrap one server-real session id into this device's virtual form. */
  virtualize(id: string): string
  /** Whether a value already IS a virtual id (rewriters skip those). */
  isVirtual(value: unknown): boolean
}

/** Result of a pure adapter wire-surface extraction: either a 16-hex digest
 * over the installed plugin build's wire surface, or an unhealthy reason
 * string when the extractor could not recognize the expected surface. */
export type AdapterSurfaceExtractResult =
  | { ok: true; digest: string }
  | { ok: false; reason: string }

/** Declarative, pure wire-surface extractor attached to a BridgeAdapter.
 * Host wiring reads `entryFile` relative to the target plugin's package
 * directory and passes its UTF-8 text to `extract`; adapter modules stay
 * pure and never touch the filesystem. */
export interface AdapterSurfaceExtractor {
  entryFile: string
  extract(source: string): AdapterSurfaceExtractResult
}

/** The hook members the framework calls, structurally. `src/adapters/
 * types.ts`'s `BridgeAdapter` conforms to this shape by construction. */
export interface AdapterHooks {
  client?: {
    request?(ctx: AdapterRequestContext): AdapterVerdict
    response?(ctx: AdapterResponseContext): unknown
  }
  server?: {
    request?(ctx: AdapterRequestContext): AdapterVerdict
  }
}

export interface BridgeAdapterDefinition {
  plugin: string
  versions: readonly string[]
  routes: readonly AdapterRoute[]
  surfaces?: Readonly<Record<string, string>>
  surfaceExtractor?: AdapterSurfaceExtractor
  backendFiles?: readonly string[]
  defaultConsent?: boolean
  viaGatewayRefusals?: readonly ViaGatewayRefusalRule[]
  refusalTelemetry?: Readonly<Record<string, TelemetryErrorCode>>
  client?: {
    request?(ctx: AdapterRequestContext): AdapterVerdict
    response?(ctx: AdapterResponseContext): unknown
  }
  server?: {
    request?(ctx: AdapterRequestContext): AdapterVerdict
  }
}

/** One adapter after validation: the route table, the digest the registry
 * entry carries, the registry-shaped declaration (server-scope routes —
 * an adapter is whole-machine data by definition), and the hooks. */
export interface NormalizedAdapter {
  plugin: string
  /** The exact versions this adapter was written against; the INSTALLED
   * version must be among them — or its wire surface must be whitelisted in
   * the adapter's `surfaces` table (PB-19) — or the adapter does not
   * register. */
  versions: readonly string[]
  routes: NormalizedAdapterRoute[]
  /** The digest of the ROUTE TABLE (locator and match included) — the
   * value the registry entry and the handshake both carry. */
  digest: string
  /** What went into the registry: version = the INSTALLED version, digest
   * = {@link digest}, routes = the forwardable (non-local) ones. */
  declaration: NormalizedDeclaration
  defaultConsent: boolean
  hooks: AdapterHooks
}

/** The npm package name of an adapter's target, same shape the cooperative
 * declarations validate. */
const PLUGIN_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const HEX16_PATTERN = /^[0-9a-f]{16}$/u
const MAX_ROUTES = 64
const TELEMETRY_ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(TELEMETRY_ERROR_CODES)
const FORBIDDEN_TELEMETRY_REASON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** The body cap an ADAPTER route may declare: the relay's own upload
 * budget (`MAX_UPLOAD_BYTES` in upload-limits.ts), which the better-sidebar
 * upload route rides. The same 500 MiB the cooperative declaration's
 * maxBody allows — both read the one constant since PB-20; raw media
 * uploads are exactly what an adapter exists to carry. */
export const MAX_ADAPTER_BODY_BYTES = MAX_UPLOAD_BYTES

function fail(field: string, detail: string): never {
  throw new Error(`invalid adapter, ${field}: ${detail}`)
}

function isStrictPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

type EvaluatedAdapterRequestVerdict =
  | { allow: true; bodyText?: string; query?: URLSearchParams; headerTimeoutMs?: number }
  | { allow: false; reason: string }

export function evaluateAdapterRequestHook(
  hook: (ctx: AdapterRequestContext) => AdapterVerdict,
  ctx: AdapterRequestContext,
): EvaluatedAdapterRequestVerdict {
  let raw: unknown
  try {
    raw = hook(ctx)
  } catch {
    return { allow: false, reason: 'internal' }
  }
  if (swallowThenable(raw)) {
    return { allow: false, reason: 'internal' }
  }
  if (!isStrictPlainObject(raw)) {
    return { allow: false, reason: 'internal' }
  }
  let allow: unknown
  try {
    allow = raw.allow
  } catch {
    return { allow: false, reason: 'internal' }
  }
  if (typeof allow !== 'boolean') {
    return { allow: false, reason: 'internal' }
  }
  if (allow) {
    let body: unknown
    let query: unknown
    let headerTimeoutMs: unknown
    try {
      body = raw.body
      query = raw.query
      headerTimeoutMs = raw.headerTimeoutMs
    } catch {
      return { allow: false, reason: 'internal' }
    }
    const bodyThenable = body !== undefined && swallowThenable(body)
    const queryThenable = query !== undefined && swallowThenable(query)
    const timeoutThenable = headerTimeoutMs !== undefined && swallowThenable(headerTimeoutMs)
    if (bodyThenable || queryThenable || timeoutThenable) {
      return { allow: false, reason: 'internal' }
    }
    let bodyText: string | undefined
    if (body !== undefined) {
      let serialized: string | undefined
      try {
        serialized = JSON.stringify(body)
      } catch {
        return { allow: false, reason: 'internal' }
      }
      if (typeof serialized !== 'string') {
        return { allow: false, reason: 'internal' }
      }
      bodyText = serialized
    }
    let normalizedQuery: URLSearchParams | undefined
    if (query !== undefined) {
      if (!(query instanceof URLSearchParams)) {
        return { allow: false, reason: 'internal' }
      }
      try {
        normalizedQuery = new URLSearchParams(query)
      } catch {
        return { allow: false, reason: 'internal' }
      }
    }
    if (headerTimeoutMs !== undefined) {
      if (typeof headerTimeoutMs !== 'number' || !Number.isFinite(headerTimeoutMs) || headerTimeoutMs <= 0) {
        return { allow: false, reason: 'internal' }
      }
    }
    return {
      allow: true,
      ...(bodyText !== undefined ? { bodyText } : {}),
      ...(normalizedQuery !== undefined ? { query: normalizedQuery } : {}),
      ...(headerTimeoutMs !== undefined ? { headerTimeoutMs } : {}),
    }
  }
  let rawReason: unknown
  try {
    rawReason = raw.reason
  } catch {
    return { allow: false, reason: 'internal' }
  }
  return { allow: false, reason: isHeaderSafeBridgeReason(rawReason) ? rawReason : 'internal' }
}

export function evaluateAdapterResponseHook(
  hook: NonNullable<NonNullable<AdapterHooks['client']>['response']>,
  ctx: AdapterResponseContext,
): string | undefined {
  let raw: unknown
  try {
    raw = hook(ctx)
  } catch {
    return undefined
  }
  if (raw === undefined || swallowThenable(raw)) {
    return undefined
  }
  try {
    const serialized = JSON.stringify(raw)
    return typeof serialized === 'string' ? serialized : undefined
  } catch {
    return undefined
  }
}

export function evaluateAdapterDenyHook(
  hook: NonNullable<AdapterRoute['deny']>,
  info: Parameters<NonNullable<AdapterRoute['deny']>>[0],
): string | undefined {
  let raw: unknown
  try {
    raw = hook(info)
  } catch {
    return 'internal'
  }
  if (raw === undefined) return undefined
  if (swallowThenable(raw)) return 'internal'
  return isHeaderSafeBridgeReason(raw) ? raw : 'internal'
}

function isSafeRelativePackagePath(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value !== ''
    && !value.startsWith('/')
    && !value.startsWith('\\')
    && !/^[A-Za-z]:/u.test(value)
    && !value.includes('..')
    && !value.includes('\0')
  )
}

/** Validate an adapter's optional `surfaceExtractor` descriptor. Exported so
 * host wiring can verify `entryFile` before reading from disk, using the same
 * rules as `normalizeAdapter`. */
export function validateSurfaceExtractor(value: unknown): AdapterSurfaceExtractor | undefined {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) fail('surfaceExtractor', 'expected an object')
  for (const key of Object.keys(value)) {
    if (key !== 'entryFile' && key !== 'extract') {
      fail(`surfaceExtractor.${key}`, 'unknown field (typo guard)')
    }
  }
  const { entryFile, extract } = value
  if (!isSafeRelativePackagePath(entryFile)) {
    fail('surfaceExtractor.entryFile', 'must be a non-empty relative path without ".." or leading "/"')
  }
  if (typeof extract !== 'function') {
    fail('surfaceExtractor.extract', 'must be a function')
  }
  return {
    entryFile,
    extract: extract as AdapterSurfaceExtractor['extract'],
  }
}

export function validateBackendFiles(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    fail('backendFiles', 'must be a non-empty array of relative paths')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const [index, entry] of value.entries()) {
    if (!isSafeRelativePackagePath(entry)) {
      fail(`backendFiles[${index}]`, 'must be a non-empty relative path without ".." or leading "/"')
    }
    if (seen.has(entry)) {
      fail(`backendFiles[${index}]`, `duplicate path "${entry}"`)
    }
    seen.add(entry)
    out.push(entry)
  }
  return out
}

function validateViaGatewayRefusalRule(rule: unknown, ruleIndex: number): ViaGatewayRefusalRule {
  if (!isStrictPlainObject(rule)) fail(`viaGatewayRefusals[${ruleIndex}]`, 'expected an object')
  for (const key of Object.keys(rule)) {
    if (key !== 'path' && key !== 'match' && key !== 'methods' && key !== 'status') {
      fail(`viaGatewayRefusals[${ruleIndex}].${key}`, 'unknown field (typo guard)')
    }
  }
  const { path: rulePath, match: ruleMatch, methods: ruleMethods, status: ruleStatus } = rule
  if (typeof rulePath !== 'string' || rulePath === '' || !rulePath.startsWith('/') || rulePath.includes('?') || rulePath.includes('#') || rulePath.includes('..') || /\s/u.test(rulePath)) {
    fail(`viaGatewayRefusals[${ruleIndex}].path`, `"${String(rulePath)}" must be a plain absolute path`)
  }
  if (rulePath.startsWith('/_dsh/') || rulePath.startsWith('/api')) {
    fail(`viaGatewayRefusals[${ruleIndex}].path`, `"${rulePath}" starts with a host-owned prefix (/_dsh/ or /api)`)
  }
  let match: 'exact' | 'prefix' | undefined
  if (ruleMatch !== undefined) {
    if (ruleMatch !== 'exact' && ruleMatch !== 'prefix') {
      fail(`viaGatewayRefusals[${ruleIndex}].match`, 'must be "exact" or "prefix"')
    }
    match = ruleMatch
  }
  let methods: string[] | undefined
  if (ruleMethods !== undefined) {
    if (!Array.isArray(ruleMethods) || ruleMethods.length === 0) {
      fail(`viaGatewayRefusals[${ruleIndex}].methods`, 'must be a non-empty array of HTTP methods')
    }
    methods = []
    for (let i = 0; i < ruleMethods.length; i += 1) {
      const entry: unknown = ruleMethods[i]
      if (typeof entry !== 'string') {
        fail(`viaGatewayRefusals[${ruleIndex}].methods`, `${JSON.stringify(entry ?? null)} is not one of ${BRIDGE_METHODS.join(', ')}`)
      }
      if (!(BRIDGE_METHODS as readonly string[]).includes(entry)) {
        fail(`viaGatewayRefusals[${ruleIndex}].methods`, `${JSON.stringify(entry)} is not one of ${BRIDGE_METHODS.join(', ')}`)
      }
      methods.push(entry)
    }
  }
  let status: number | undefined
  if (ruleStatus !== undefined) {
    if (typeof ruleStatus !== 'number' || !Number.isInteger(ruleStatus) || ruleStatus < 400 || ruleStatus > 599) {
      fail(`viaGatewayRefusals[${ruleIndex}].status`, 'must be an integer HTTP error status between 400 and 599')
    }
    status = ruleStatus
  }
  return {
    path: rulePath,
    ...(match !== undefined ? { match } : {}),
    ...(methods !== undefined ? { methods } : {}),
    ...(status !== undefined ? { status } : {}),
  }
}

/** Validate an adapter's `viaGatewayRefusals` declaration and return a clean
 * copy. Throws the field-naming adapter error on any illegal shape. */
export function validateViaGatewayRefusals(value: unknown): ViaGatewayRefusalRule[] {
  if (!Array.isArray(value)) {
    fail('viaGatewayRefusals', 'must be an array of refusal rules')
  }
  const rules: ViaGatewayRefusalRule[] = []
  for (let ruleIndex = 0; ruleIndex < value.length; ruleIndex += 1) {
    rules.push(validateViaGatewayRefusalRule(value[ruleIndex], ruleIndex))
  }
  return rules
}

function isValidRefusalReason(reason: string): boolean {
  return reason !== '' && !FORBIDDEN_TELEMETRY_REASON_KEYS.has(reason)
}

function isValidTelemetryErrorCode(code: unknown): code is TelemetryErrorCode {
  return typeof code === 'string' && TELEMETRY_ERROR_CODE_SET.has(code)
}

/** Validate an adapter's `refusalTelemetry` declaration and return a clean
 * null-prototype map. Throws the field-naming adapter error on any illegal
 * shape. */
export function validateRefusalTelemetry(value: unknown): Record<string, TelemetryErrorCode> {
  if (!isStrictPlainObject(value)) {
    fail('refusalTelemetry', 'expected an object (refusal reason → TelemetryErrorCode)')
  }
  const normalized: Record<string, TelemetryErrorCode> = Object.create(null)
  for (const [reason, code] of Object.entries(value)) {
    if (!isValidRefusalReason(reason)) {
      fail(`refusalTelemetry.${reason}`, 'reason key must be a non-empty plain string')
    }
    if (!isValidTelemetryErrorCode(code)) {
      fail(`refusalTelemetry.${reason}`, `"${String(code)}" is not a valid TelemetryErrorCode`)
    }
    normalized[reason] = code
  }
  return normalized
}

/** Structural view of an adapter's two static refusal declarations. */
export interface AdapterRefusalDeclaration {
  readonly viaGatewayRefusals?: unknown
  readonly refusalTelemetry?: unknown
}

/** Structural view of a server adapter entry validated by
 * {@link assertValidAdapters}. `BridgeAdapter` in `src/adapters/types.ts`
 * conforms structurally so the framework core never imports from
 * `src/adapters/`. */
export interface AdapterRegistryEntry extends AdapterRefusalDeclaration {
  readonly plugin: unknown
}

/** Reject a server adapter registry whose entries are malformed, collide on
 * `plugin` name, declare invalid static `viaGatewayRefusals`, or map the same
 * `refusalTelemetry` reason to conflicting telemetry error codes.
 * Mirrors client-side `assertValidClientAdapterRules`: an empty array passes,
 * and identical `reason -> code` declarations across adapters remain allowed. */
export function assertValidAdapters(adapters: readonly AdapterRegistryEntry[]): void {
  if (!Array.isArray(adapters)) {
    throw new Error('server adapters: registry must be an array')
  }
  const byPlugin = new Set<string>()
  const byReason = new Map<string, { code: TelemetryErrorCode; plugin: string }>()
  for (const adapter of adapters) {
    if (!isPlainObject(adapter)) {
      throw new Error('server adapters: every adapter entry must be an object')
    }
    const plugin = adapter.plugin
    if (typeof plugin !== 'string' || plugin.trim() === '' || plugin !== plugin.trim()) {
      throw new Error('server adapters: every adapter needs a non-empty trimmed string plugin')
    }
    if (byPlugin.has(plugin)) {
      throw new Error(`server adapters: duplicate plugin "${plugin}" — two adapters cannot share one plugin slot`)
    }
    byPlugin.add(plugin)
    if (adapter.viaGatewayRefusals !== undefined) {
      validateViaGatewayRefusals(adapter.viaGatewayRefusals)
    }
    if (adapter.refusalTelemetry !== undefined) {
      const normalized = validateRefusalTelemetry(adapter.refusalTelemetry)
      for (const [reason, code] of Object.entries(normalized)) {
        const existing = byReason.get(reason)
        if (existing !== undefined && existing.code !== code) {
          throw new Error(
            `server adapters: refusalTelemetry conflict for reason "${reason}" — "${existing.plugin}" maps it to "${existing.code}" while "${plugin}" maps it to "${code}"`,
          )
        }
        if (existing === undefined) {
          byReason.set(reason, { code, plugin })
        }
      }
    }
  }
}

/** Collect every valid via-gateway refusal rule declared across the adapters,
 * independently of installed version matching or bridge registration.
 * Malformed rules are skipped entry by entry so one bad declaration never
 * disables valid rules. */
export function collectViaGatewayRefusals(adapters: readonly AdapterRefusalDeclaration[]): ViaGatewayRefusalRule[] {
  const collected: ViaGatewayRefusalRule[] = []
  for (const adapter of adapters) {
    const declared = adapter.viaGatewayRefusals
    if (!Array.isArray(declared)) continue
    for (const [ruleIndex, rule] of declared.entries()) {
      try {
        collected.push(validateViaGatewayRefusalRule(rule, ruleIndex))
      } catch {
        // Skip the malformed rule; valid rules in the same list stay active.
      }
    }
  }
  return collected
}

/** Collect every valid refusal-telemetry mapping declared across the adapters,
 * independently of installed version matching or bridge registration.
 * Malformed entries and reserved prototype keys are skipped. */
export function collectRefusalTelemetry(adapters: readonly AdapterRefusalDeclaration[]): Record<string, TelemetryErrorCode> {
  const collected: Record<string, TelemetryErrorCode> = Object.create(null)
  for (const adapter of adapters) {
    const declared = adapter.refusalTelemetry
    if (!isStrictPlainObject(declared)) continue
    for (const [reason, code] of Object.entries(declared)) {
      if (!isValidRefusalReason(reason) || !isValidTelemetryErrorCode(code)) continue
      collected[reason] = code
    }
  }
  return collected
}

function validateRequiresSurface(value: unknown, index: number): string | readonly string[] | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') {
    if (!HEX16_PATTERN.test(value)) {
      fail(`routes[${index}].requiresSurface`, 'must be a 16-hex surface digest')
    }
    return value
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      fail(`routes[${index}].requiresSurface`, 'must be a non-empty array of 16-hex surface digests')
    }
    const seen = new Set<string>()
    const digests: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string' || !HEX16_PATTERN.test(entry)) {
        fail(`routes[${index}].requiresSurface`, 'every entry must be a 16-hex surface digest')
      }
      if (seen.has(entry)) {
        fail(`routes[${index}].requiresSurface`, `duplicate surface digest "${entry}"`)
      }
      seen.add(entry)
      digests.push(entry)
    }
    return digests
  }
  fail(`routes[${index}].requiresSurface`, 'must be a 16-hex surface digest or non-empty array of unique 16-hex digests')
}

interface ValidatedAdapterShell {
  readonly plugin: string
  readonly versions: readonly string[]
  readonly routes: readonly unknown[]
  readonly surfaces: Readonly<Record<string, string>> | undefined
  readonly surfaceExtractor: AdapterSurfaceExtractor | undefined
  readonly backendFiles: readonly string[] | undefined
  readonly rawDefaultConsent: boolean | undefined
  readonly defaultConsent: boolean
  readonly viaGatewayRefusals: readonly ViaGatewayRefusalRule[] | undefined
  readonly refusalTelemetry: Readonly<Record<string, TelemetryErrorCode>> | undefined
  readonly hooks: AdapterHooks
  readonly clientSnapshot: BridgeAdapterDefinition['client']
  readonly serverSnapshot: BridgeAdapterDefinition['server']
}

function validateAdapterHooks(
  rawClient: unknown,
  rawServer: unknown,
): {
  readonly hooks: AdapterHooks
  readonly clientSnapshot: BridgeAdapterDefinition['client']
  readonly serverSnapshot: BridgeAdapterDefinition['server']
} {
  const hooks: AdapterHooks = {}
  let clientSnapshot: BridgeAdapterDefinition['client']
  let serverSnapshot: BridgeAdapterDefinition['server']
  if (rawClient !== undefined) {
    if (!isPlainObject(rawClient)) fail('client', 'expected an object')
    for (const key of Object.keys(rawClient)) {
      if (key !== 'request' && key !== 'response') {
        fail(`client.${key}`, 'unknown field (typo guard)')
      }
    }
    const { request: clientRequest, response: clientResponse } = rawClient
    if (clientRequest !== undefined && typeof clientRequest !== 'function') {
      fail('client.request', 'must be a function')
    }
    if (clientResponse !== undefined && typeof clientResponse !== 'function') {
      fail('client.response', 'must be a function')
    }
    if (typeof clientRequest === 'function' || typeof clientResponse === 'function') {
      const reqFn = typeof clientRequest === 'function'
        ? (clientRequest as (ctx: AdapterRequestContext) => AdapterVerdict)
        : undefined
      const resFn = typeof clientResponse === 'function'
        ? (clientResponse as (ctx: AdapterResponseContext) => unknown)
        : undefined
      hooks.client = {
        ...(reqFn !== undefined ? { request: (ctx: AdapterRequestContext) => reqFn(ctx) } : {}),
        ...(resFn !== undefined ? { response: (ctx: AdapterResponseContext) => resFn(ctx) } : {}),
      }
      clientSnapshot = Object.freeze({
        ...(reqFn !== undefined ? { request: reqFn } : {}),
        ...(resFn !== undefined ? { response: resFn } : {}),
      })
    }
  }
  if (rawServer !== undefined) {
    if (!isPlainObject(rawServer)) fail('server', 'expected an object')
    for (const key of Object.keys(rawServer)) {
      if (key !== 'request') {
        fail(`server.${key}`, 'unknown field (typo guard)')
      }
    }
    const { request: serverRequest } = rawServer
    if (serverRequest !== undefined && typeof serverRequest !== 'function') {
      fail('server.request', 'must be a function')
    }
    if (typeof serverRequest === 'function') {
      const reqFn = serverRequest as (ctx: AdapterRequestContext) => AdapterVerdict
      hooks.server = {
        request: (ctx: AdapterRequestContext) => reqFn(ctx),
      }
      serverSnapshot = Object.freeze({ request: reqFn })
    }
  }
  return { hooks, clientSnapshot, serverSnapshot }
}

function validateAdapterShell(input: unknown): ValidatedAdapterShell {
  if (!isPlainObject(input)) fail('adapter', 'expected an object')
  for (const key of Object.keys(input)) {
    if (
      key !== 'plugin'
      && key !== 'versions'
      && key !== 'routes'
      && key !== 'client'
      && key !== 'server'
      && key !== 'surfaces'
      && key !== 'defaultConsent'
      && key !== 'surfaceExtractor'
      && key !== 'backendFiles'
      && key !== 'viaGatewayRefusals'
      && key !== 'refusalTelemetry'
    ) {
      fail(key, 'unknown field (typo guard)')
    }
  }
  const {
    plugin,
    versions: rawVersions,
    routes: rawRoutes,
    surfaces: rawSurfaces,
    defaultConsent: rawDefaultConsent,
    surfaceExtractor: rawSurfaceExtractor,
    backendFiles: rawBackendFiles,
    viaGatewayRefusals: rawViaGatewayRefusals,
    refusalTelemetry: rawRefusalTelemetry,
    client: rawClient,
    server: rawServer,
  } = input
  if (rawDefaultConsent !== undefined && typeof rawDefaultConsent !== 'boolean') {
    fail('defaultConsent', 'must be a boolean')
  }
  let viaGatewayRefusals: readonly ViaGatewayRefusalRule[] | undefined
  if (rawViaGatewayRefusals !== undefined) {
    const validatedRefusals = validateViaGatewayRefusals(rawViaGatewayRefusals)
    viaGatewayRefusals = Object.freeze(
      validatedRefusals.map((r) => Object.freeze({
        ...r,
        ...(r.methods !== undefined ? { methods: Object.freeze([...r.methods]) } : {}),
      })),
    )
  }
  let refusalTelemetry: Readonly<Record<string, TelemetryErrorCode>> | undefined
  if (rawRefusalTelemetry !== undefined) {
    refusalTelemetry = Object.freeze(validateRefusalTelemetry(rawRefusalTelemetry))
  }
  const validatedExtractor = validateSurfaceExtractor(rawSurfaceExtractor)
  const surfaceExtractor = validatedExtractor !== undefined ? Object.freeze({ ...validatedExtractor }) : undefined
  const validatedBackendFiles = validateBackendFiles(rawBackendFiles)
  const backendFiles = validatedBackendFiles !== undefined ? Object.freeze([...validatedBackendFiles]) : undefined
  if (typeof plugin !== 'string' || plugin === '' || plugin.length > 214 || !PLUGIN_PATTERN.test(plugin)) {
    fail('plugin', `"${String(plugin)}" is not an npm package name`)
  }
  if (!Array.isArray(rawVersions) || rawVersions.length === 0) {
    fail('versions', 'must be a non-empty array of version strings')
  }
  const versionsCopy: string[] = []
  for (let i = 0; i < rawVersions.length; i += 1) {
    const entry: unknown = rawVersions[i]
    if (typeof entry !== 'string' || entry.trim() === '') {
      fail('versions', 'must be a non-empty array of version strings')
    }
    versionsCopy.push(entry)
  }
  let surfaces: Readonly<Record<string, string>> | undefined
  if (rawSurfaces !== undefined) {
    if (!isPlainObject(rawSurfaces)) fail('surfaces', 'expected an object (digest16 → remark)')
    const surfacesCopy: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(rawSurfaces)) {
      if (!/^[0-9a-f]{16}$/u.test(key)) fail(`surfaces.${key}`, 'the key must be a 16-hex surface digest')
      if (typeof value !== 'string' || value === '') fail(`surfaces.${key}`, 'the remark must be a non-empty string')
      surfacesCopy[key] = value
    }
    surfaces = Object.freeze(surfacesCopy)
  }
  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) fail('routes', 'must be a non-empty array')
  if (rawRoutes.length > MAX_ROUTES) fail('routes', `${rawRoutes.length} routes exceeds the ${MAX_ROUTES} cap`)
  const routesCopy: unknown[] = []
  for (let i = 0; i < rawRoutes.length; i += 1) {
    routesCopy.push(rawRoutes[i])
  }
  const { hooks, clientSnapshot, serverSnapshot } = validateAdapterHooks(rawClient, rawServer)
  return {
    plugin,
    versions: Object.freeze(versionsCopy),
    routes: routesCopy,
    surfaces,
    surfaceExtractor,
    backendFiles,
    rawDefaultConsent: rawDefaultConsent as boolean | undefined,
    defaultConsent: rawDefaultConsent === true,
    viaGatewayRefusals,
    refusalTelemetry,
    hooks,
    clientSnapshot,
    serverSnapshot,
  }
}

function freezeAdapterLocator(locator: AdapterLocator): AdapterLocator {
  if (locator.in === 'json-body') {
    return Object.freeze({ in: 'json-body' as const, fields: Object.freeze([...locator.fields]) })
  }
  return Object.freeze({ ...locator })
}

function cloneAndFreezeAdapterRoute(route: NormalizedAdapterRoute): AdapterRoute {
  return Object.freeze({
    path: route.path,
    match: route.match,
    methods: Object.freeze([...route.methods]),
    maxBody: route.maxBody,
    stream: route.stream,
    upgrade: route.upgrade,
    locator: freezeAdapterLocator(route.locator),
    local: route.local,
    ...(route.requiresSurface !== undefined
      ? {
          requiresSurface: typeof route.requiresSurface === 'string'
            ? route.requiresSurface
            : Object.freeze([...route.requiresSurface]),
        }
      : {}),
    ...(route.deny !== undefined ? { deny: route.deny } : {}),
  })
}

function validateAndNormalizeAdapterRoute(route: unknown, index: number): NormalizedAdapterRoute {
  if (!isPlainObject(route)) fail(`routes[${index}]`, 'expected an object')
  for (const key of Object.keys(route)) {
    if (
      key !== 'path'
      && key !== 'match'
      && key !== 'methods'
      && key !== 'maxBody'
      && key !== 'stream'
      && key !== 'upgrade'
      && key !== 'locator'
      && key !== 'local'
      && key !== 'deny'
      && key !== 'requiresSurface'
    ) {
      fail(`routes[${index}].${key}`, 'unknown field (typo guard)')
    }
  }
  const {
    path,
    match,
    methods,
    maxBody,
    stream,
    upgrade,
    locator,
    local,
    deny,
    requiresSurface: rawRequiresSurface,
  } = route as Record<string, unknown>
  const requiresSurface = validateRequiresSurface(rawRequiresSurface, index)
  if (typeof path !== 'string' || path === '' || !path.startsWith('/') || path.includes('?') || path.includes('#') || path.includes('..') || /\s/u.test(path)) {
    fail(`routes[${index}].path`, `"${String(path)}" must be a plain absolute path`)
  }
  if (path.startsWith('/_dsh/') || path.startsWith('/api')) {
    fail(`routes[${index}].path`, `"${path}" starts with a host-owned prefix (/_dsh/ or /api)`)
  }
  if (match !== 'exact' && match !== 'prefix') fail(`routes[${index}].match`, 'must be "exact" or "prefix"')
  let normalizedMethods: string[]
  if (methods === undefined) {
    normalizedMethods = ['GET']
  } else {
    if (!Array.isArray(methods) || methods.length === 0) fail(`routes[${index}].methods`, 'must be a non-empty array of HTTP methods')
    const upper: string[] = []
    for (let i = 0; i < methods.length; i += 1) {
      const entry: unknown = methods[i]
      if (typeof entry !== 'string' || !(BRIDGE_METHODS as readonly string[]).includes(entry)) {
        fail(`routes[${index}].methods`, `${JSON.stringify(entry ?? null)} is not one of ${BRIDGE_METHODS.join(', ')}`)
      }
      if (!upper.includes(entry)) upper.push(entry)
    }
    upper.sort()
    normalizedMethods = upper
  }
  const normalizedMaxBody = maxBody === undefined ? DEFAULT_ROUTE_BODY_BYTES : maxBody
  if (typeof normalizedMaxBody !== 'number' || !Number.isInteger(normalizedMaxBody) || normalizedMaxBody <= 0 || normalizedMaxBody > MAX_ADAPTER_BODY_BYTES) {
    fail(`routes[${index}].maxBody`, `must be a positive integer up to ${MAX_ADAPTER_BODY_BYTES}`)
  }
  const normalizedStream = stream === undefined ? false : stream
  if (typeof normalizedStream !== 'boolean') fail(`routes[${index}].stream`, 'must be a boolean')
  const normalizedUpgrade = upgrade === undefined ? false : upgrade
  if (typeof normalizedUpgrade !== 'boolean') fail(`routes[${index}].upgrade`, 'must be a boolean')
  if (normalizedUpgrade) {
    if (normalizedStream) fail(`routes[${index}].upgrade`, 'cannot be combined with stream')
    if (normalizedMethods.some((entry) => entry !== 'GET')) fail(`routes[${index}].upgrade`, 'upgrade routes are GET-only')
    if (match === 'prefix') fail(`routes[${index}].match`, 'cannot combine match: "prefix" with upgrade: true')
  }
  if (!isPlainObject(locator)) fail(`routes[${index}].locator`, 'expected an object')
  const locIn = locator.in
  let normalizedLocator: AdapterLocator
  if (locIn === 'query') {
    const locName = locator.name
    if (typeof locName !== 'string' || !SESSION_PARAM_PATTERN.test(locName)) {
      fail(`routes[${index}].locator.name`, 'must be a query parameter name')
    }
    normalizedLocator = { in: 'query', name: locName }
  } else if (locIn === 'path-segment') {
    const locIndex = locator.index
    if (typeof locIndex !== 'number' || !Number.isInteger(locIndex) || locIndex < 0) {
      fail(`routes[${index}].locator.index`, 'must be a non-negative integer')
    }
    if (match !== 'prefix') fail(`routes[${index}].locator`, 'path-segment locating needs a prefix route')
    normalizedLocator = { in: 'path-segment', index: locIndex }
  } else if (locIn === 'json-body') {
    const locFields = locator.fields
    if (!Array.isArray(locFields) || locFields.length === 0) {
      fail(`routes[${index}].locator.fields`, 'must be a non-empty array of top-level field names')
    }
    const copiedFields: string[] = []
    for (let i = 0; i < locFields.length; i += 1) {
      const f: unknown = locFields[i]
      if (typeof f !== 'string' || f === '') {
        fail(`routes[${index}].locator.fields`, 'must be a non-empty array of top-level field names')
      }
      copiedFields.push(f)
    }
    normalizedLocator = { in: 'json-body', fields: copiedFields }
  } else if (locIn === 'server') {
    const locFrom = locator.from
    const locName = locator.name
    if (locFrom !== 'query' && locFrom !== 'header') {
      fail(`routes[${index}].locator.from`, 'must be "query" or "header"')
    }
    if (locFrom === 'query') {
      if (typeof locName !== 'string' || !SESSION_PARAM_PATTERN.test(locName)) {
        fail(`routes[${index}].locator.name`, 'must be a query parameter name')
      }
    } else {
      if (!isValidServerLocatorHeaderName(locName)) {
        fail(`routes[${index}].locator.name`, `"${String(locName)}" must be a lowercase x-* header name not starting with x-zen-remote- or x-zr-`)
      }
      if (normalizedUpgrade) {
        fail(`routes[${index}].locator`, 'server header locator cannot be combined with upgrade')
      }
    }
    normalizedLocator = { in: 'server', from: locFrom, name: locName }
  } else {
    fail(`routes[${index}].locator.in`, 'must be "query", "path-segment", "json-body" or "server"')
  }
  if (local !== undefined && local !== true && local !== false) fail(`routes[${index}].local`, 'must be a boolean')
  const normalizedLocal: boolean = local === true
  if (deny !== undefined && typeof deny !== 'function') fail(`routes[${index}].deny`, 'must be a function or omitted')
  return {
    path,
    match,
    methods: normalizedMethods,
    maxBody: normalizedMaxBody,
    stream: normalizedStream,
    upgrade: normalizedUpgrade,
    locator: normalizedLocator,
    local: normalizedLocal,
    ...(requiresSurface !== undefined ? { requiresSurface } : {}),
    ...(deny !== undefined && typeof deny === 'function' ? { deny: deny as AdapterRoute['deny'] } : {}),
  }
}

function snapshotAdapterDefinition(
  input: unknown,
  forbidDefaultConsent: boolean,
): BridgeAdapterDefinition {
  const shell = validateAdapterShell(input)
  const seenByPath = new Map<string, Set<string> | null>()
  const frozenRoutes: AdapterRoute[] = []
  for (const [index, route] of shell.routes.entries()) {
    const normalizedRoute = validateAndNormalizeAdapterRoute(route, index)
    const existing = seenByPath.get(normalizedRoute.path)
    if (normalizedRoute.requiresSurface === undefined) {
      if (existing !== undefined) {
        fail(`routes[${index}].path`, `duplicate path "${normalizedRoute.path}"`)
      }
      seenByPath.set(normalizedRoute.path, null)
    } else {
      if (existing === null) {
        fail(`routes[${index}].path`, `duplicate path "${normalizedRoute.path}"`)
      }
      const digests = typeof normalizedRoute.requiresSurface === 'string'
        ? [normalizedRoute.requiresSurface]
        : normalizedRoute.requiresSurface
      const surfaceSet = existing ?? new Set<string>()
      for (const digest of digests) {
        if (surfaceSet.has(digest)) {
          fail(`routes[${index}].path`, `duplicate path "${normalizedRoute.path}"`)
        }
        surfaceSet.add(digest)
      }
      if (existing === undefined) seenByPath.set(normalizedRoute.path, surfaceSet)
    }
    frozenRoutes.push(cloneAndFreezeAdapterRoute(normalizedRoute))
  }
  if (forbidDefaultConsent && shell.defaultConsent) {
    throw new Error('runtime adapter: defaultConsent: true is forbidden for externally registered adapters')
  }
  return Object.freeze({
    plugin: shell.plugin,
    versions: shell.versions,
    routes: Object.freeze(frozenRoutes),
    ...(shell.surfaces !== undefined ? { surfaces: shell.surfaces } : {}),
    ...(shell.surfaceExtractor !== undefined ? { surfaceExtractor: shell.surfaceExtractor } : {}),
    ...(shell.backendFiles !== undefined ? { backendFiles: shell.backendFiles } : {}),
    ...(shell.rawDefaultConsent !== undefined ? { defaultConsent: shell.rawDefaultConsent } : {}),
    ...(shell.viaGatewayRefusals !== undefined ? { viaGatewayRefusals: shell.viaGatewayRefusals } : {}),
    ...(shell.refusalTelemetry !== undefined ? { refusalTelemetry: shell.refusalTelemetry } : {}),
    ...(shell.clientSnapshot !== undefined ? { client: shell.clientSnapshot } : {}),
    ...(shell.serverSnapshot !== undefined ? { server: shell.serverSnapshot } : {}),
  })
}

export function validateAdapterDefinition(input: unknown): void {
  snapshotAdapterDefinition(input, false)
}

export function assertValidRuntimeAdapter(
  adapter: unknown,
  existingAdapters: readonly AdapterRegistryEntry[],
): BridgeAdapterDefinition {
  const snapshot = snapshotAdapterDefinition(adapter, true)
  assertValidAdapters([...existingAdapters, snapshot])
  return snapshot
}

/** Validate one adapter's route table and fold it, together with the
 * INSTALLED plugin version, into the registry-ready form.
 *
 * Route paths follow the cooperative declaration's rules verbatim (plain
 * absolute paths, off the host-owned `/_dsh/` and `/api` prefixes) — an
 * adapter must not be able to reach anything a declaration cannot. The
 * installed version must be listed EXACTLY (`versions` are what the
 * adapter was written against) — with ONE out (PB-19): a version outside
 * the list is admitted anyway when `options.surfaceDigest` — the wiring's
 * extraction of the INSTALLED build's wire surface — is a key of the
 * adapter's `surfaces` table; the registration then carries the installed
 * version with the usual route-table digest, so two machines on the same
 * unlisted-but-surface-identical release still agree. A miss refuses with
 * the digest and the table's size in the message, for the logs.
 * @throws with a field-naming message on any illegal shape.
 */
export function normalizeAdapter(
  input: unknown,
  installedVersion: string,
  options?: { surfaceDigest?: string; backendDigest?: string },
): NormalizedAdapter {
  const shell = validateAdapterShell(input)
  const { plugin, versions, routes, surfaces, defaultConsent, hooks } = shell
  if (options?.backendDigest !== undefined && !HEX16_PATTERN.test(options.backendDigest)) {
    fail('backendDigest', 'must be a 16-hex digest')
  }
  if (!versions.includes(installedVersion)) {
    const surfaceDigest = options?.surfaceDigest
    if (!(surfaceDigest !== undefined && surfaces !== undefined && Object.hasOwn(surfaces, surfaceDigest))) {
      fail('versions', `installed version "${installedVersion}" is not among the adapter's versions (surface ${surfaceDigest ?? 'not computed'} vs ${surfaces === undefined ? 0 : Object.keys(surfaces).length} listed)`)
    }
  }

  // PB-27: the generation gate. A route carrying `requiresSurface` exists
  // only in the wire-surface generation that digest names; the INSTALLED
  // build's digest decides inclusion, so the same adapter binary produces
  // the OLD generations' route tables (and digests) byte-identically to
  // what a zen-remote without the new routes would compute. When the
  // adapter declares such routes at all, the wiring MUST offer a digest —
  // for listed versions too — otherwise every gated route would silently
  // drop and the generation they belong to would bridge half a surface:
  // refuse loudly instead (fail closed, no guessing).
  const hasGatedRoutes = routes.some((route) => isPlainObject(route) && route.requiresSurface !== undefined)
  const installedSurfaceDigest = options?.surfaceDigest
  if (hasGatedRoutes) {
    if (installedSurfaceDigest === undefined) {
      fail('routes', 'the adapter declares requiresSurface routes but no surface digest was offered for the installed build')
    }
    // Fail-closed whitelist closure: when an adapter carries both gated routes
    // and a surfaces table, a listed version whose extracted surface digest is
    // not whitelisted must fail rather than silently dropping gated routes.
    if (surfaces !== undefined && !Object.hasOwn(surfaces, installedSurfaceDigest)) {
      fail('surfaces', `installed surface digest "${installedSurfaceDigest}" is not whitelisted in the adapter's surfaces table`)
    }
  }

  const seen = new Set<string>()
  const normalized: NormalizedAdapterRoute[] = []
  for (const [index, route] of routes.entries()) {
    const normalizedRoute = validateAndNormalizeAdapterRoute(route, index)
    if (normalizedRoute.requiresSurface !== undefined && installedSurfaceDigest !== undefined) {
      const matches = typeof normalizedRoute.requiresSurface === 'string'
        ? normalizedRoute.requiresSurface === installedSurfaceDigest
        : normalizedRoute.requiresSurface.includes(installedSurfaceDigest)
      if (!matches) continue
    }
    if (seen.has(normalizedRoute.path)) fail(`routes[${index}].path`, `duplicate path "${normalizedRoute.path}"`)
    seen.add(normalizedRoute.path)
    normalized.push(normalizedRoute)
  }
  if (normalized.length === 0) fail('routes', 'no routes apply to the installed build')
  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const digest = adapterDigestOf(plugin, installedVersion, normalized)
  const routeTableDigest = adapterRouteTableDigestOf(plugin, normalized)
  // The registry entry: server-scope routes only (an adapter is whole-machine
  // data by definition — the consent wall applies per plugin, default off),
  // local routes left out (they never forward, so the server half must never
  // see them).
  const declaration: NormalizedDeclaration = {
    plugin,
    version: installedVersion,
    routes: normalized
      .filter((route) => !route.local)
      .map((route): NormalizedBridgeRoute => ({
        path: route.path,
        scope: 'server',
        sessionParam: route.locator.in === 'query' ? route.locator.name : 'sessionId',
        stream: route.stream,
        methods: route.methods.length === 1 && route.methods[0] === 'GET' ? undefined : [...route.methods],
        maxBody: route.maxBody === DEFAULT_ROUTE_BODY_BYTES ? undefined : route.maxBody,
        upgrade: route.upgrade ? true : undefined,
        // PB-26b: an upgrade route whose ids do NOT ride the query keeps its
        // locator on the registry entry — the tunnel's validation and the
        // client's upgrade surrogate read where the ids actually arrive (the
        // sidechat ws watch carries them in the post-handshake JSON frames).
        // A query route's declaration stays EXACTLY the 2.1 shape — no
        // locator key — so every older consumer and digest is untouched
        // (the adapter digest always covered route.locator and never
        // covered the declaration routes' shape).
        ...(route.locator.in === 'server' || (route.upgrade && route.locator.in !== 'query')
          ? { locator: route.locator as BridgeLocator }
          : {}),
      })),
    digest,
    adapterCompat: true,
    routeTableDigest,
    ...(installedSurfaceDigest !== undefined && HEX16_PATTERN.test(installedSurfaceDigest)
      ? { surfaceDigest: installedSurfaceDigest }
      : {}),
    ...(options?.backendDigest !== undefined ? { backendDigest: options.backendDigest } : {}),
  }
  return { plugin, versions, routes: normalized, digest, declaration, defaultConsent, hooks }
}

function hashAdapterRoutes(payload: { plugin: string; version?: string; routes: NormalizedAdapterRoute[] }): string {
  const canonical = JSON.stringify({
    plugin: payload.plugin,
    ...(payload.version !== undefined ? { version: payload.version } : {}),
    routes: payload.routes.map((route) => ({
      path: route.path,
      match: route.match,
      methods: route.methods,
      maxBody: route.maxBody,
      stream: route.stream,
      upgrade: route.upgrade,
      locator: route.locator,
      local: route.local,
    })),
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)
}

/** The digest of one adapter's route table: sha256 over a canonical JSON of
 * `{plugin, version, routes}` — the locator and the match mode INCLUDED (a
 * different locating rule is a different adapter), hex, first 16 chars.
 * Routes arrive path-sorted, so order never moves the hash. */
export function adapterDigestOf(plugin: string, version: string, routes: NormalizedAdapterRoute[]): string {
  return hashAdapterRoutes({ plugin, version, routes })
}

export function adapterRouteTableDigestOf(plugin: string, routes: NormalizedAdapterRoute[]): string {
  return hashAdapterRoutes({ plugin, routes })
}

/** The prefix-match rule, shared verbatim by both halves: equality, or any
 * deeper sub-path (`startsWith(path + '/')`), on the RAW undecoded pathname. */
export function adapterPathMatches(route: NormalizedAdapterRoute, pathname: string): boolean {
  if (route.match === 'exact') return pathname === route.path
  return pathname === route.path || pathname.startsWith(`${route.path}/`)
}

/** The prefix TAIL's shape red line (PB-23b): the part of the RAW pathname
 * AFTER a matched prefix path — the variable tail prefix matching admits —
 * refuses `?`, `#`, `..` and whitespace. Exact equality inherited these
 * declaration-side red lines structurally (the declared path itself passed
 * them at registration); a prefix hit forwards an arbitrary tail straight
 * into the loopback request line, so the tail carries them itself. A `?`
 * would break the parse-once query discipline (the loopback appends ITS
 * `?query`, and a host splits at the FIRST `?` — the unchecked part would
 * ride in as query); a `#` is fragment garbage in the request line;
 * whitespace mirrors the declaration rule. `..` is refused RAW and in its
 * `%2e`/`%2E` encoding — ANY encoded dot, not just the `%2e%2e` pair, since
 * a mixed form like `.%2e.` decodes to dot-dot and would slip a pair-only
 * check. The verdict deliberately runs on the RAW bytes (reject-on-sight),
 * not decode-then-check: `.` is RFC 3986-unreserved, so no legitimate
 * encoder — including this module's own `encodeURIComponent` rewrite — ever
 * produces `%2e`, while a decoded verdict would depend on the decode depth
 * (`%252e%252e` survives one decode) and on malformed-escape handling,
 * i.e. on exactly the host-decoder behavior this red line exists because it
 * is NOT pinned. The check is tail-only because a declaration may legally
 * carry `%` (only these four shapes are refused at registration) — judging
 * the whole pathname would retro-illegalize blessed declarations. Both
 * halves answer the refusal with 400 `bad-request`, the coordinate-shape
 * code the entries already use (no client classifies on it). */
const TAIL_SHAPE_VIOLATION = /[?#\s]|\.\.|%2e/iu

/** Whether {@link adapterPathMatches} hit via a deeper tail whose shape
 * breaks the red line — `false` for a non-match (the caller's routing
 * refusal answers first) and for an equality hit (no tail at all). */
export function adapterTailShapeViolation(route: NormalizedAdapterRoute, pathname: string): boolean {
  if (!adapterPathMatches(route, pathname)) return false
  if (pathname === route.path) return false
  return TAIL_SHAPE_VIOLATION.test(pathname.slice(route.path.length))
}

/** The adapter route a forwarded request hit, or `undefined`. `local`
 * routes never match here — they stay on the sub-client's own machine in
 * both directions, so the server half must never see (nor serve) them. */
export function matchAdapterRoute(adapters: readonly NormalizedAdapter[] | undefined, pathname: string): { adapter: NormalizedAdapter; route: NormalizedAdapterRoute } | undefined {
  if (adapters === undefined) return undefined
  for (const adapter of adapters) {
    for (const route of adapter.routes) {
      if (route.local) continue
      if (adapterPathMatches(route, pathname)) return { adapter, route }
    }
  }
  return undefined
}

/** One located session id: where it sat and the value as found. */
export interface AdapterIdHit {
  kind: 'query' | 'path-segment' | 'json-body'
  /** The query parameter or JSON field name; undefined for a path segment. */
  key: string | undefined
  value: string
}

/** Thrown when a query parameter the locator reads appears with MORE than
 * one value: the cooperative bridge refuses such requests as `bad-query`
 * (a duplicated id is a shape violation, never a forward of whichever
 * duplicate a parser happens to keep), and so does the adapter (PB-12
 * review note — the old behavior silently collapsed to `set`, rewriting
 * only one of the values). Callers catch this and answer 503/400
 * `bad-query`. */
export class AdapterMultiValueQueryError extends Error {
  constructor(name: string) {
    super(`query parameter "${name}" appears more than once`)
    this.name = 'AdapterMultiValueQueryError'
  }
}

/** Locate the session ids one request carries for one route. A query
 * parameter counts once per value it appears with; a JSON body field counts
 * when present with a non-empty string value; a path segment counts when
 * the segment exists (decoded once off the wire). */
export function locateAdapterIds(route: NormalizedAdapterRoute, pathname: string, search: URLSearchParams, body: unknown): AdapterIdHit[] {
  const hits: AdapterIdHit[] = []
  const locator = route.locator
  if (locator.in === 'query') {
    const values = search.getAll(locator.name)
    if (values.length > 1) throw new AdapterMultiValueQueryError(locator.name)
    for (const value of values) {
      if (value !== '') hits.push({ kind: 'query', key: locator.name, value })
    }
  } else if (locator.in === 'path-segment') {
    // `index` counts the segments AFTER the declared path: /p/api + open/X
    // → index 0 is "open", index 1 is "X". In split('/') terms the prefix
    // occupies subscripts 1..prefixDepth, so the target sits one past it.
    const prefixDepth = route.path.split('/').length - 1
    const segments = pathname.split('/')
    const at = prefixDepth + 1 + locator.index
    if (at < segments.length && segments[at] !== '') {
      let decoded = segments[at]
      try {
        decoded = decodeURIComponent(segments[at])
      } catch {
        // A malformed escape stays verbatim — the value simply will not be
        // a session id.
      }
      hits.push({ kind: 'path-segment', key: undefined, value: decoded })
    }
  } else if (locator.in === 'json-body') {
    if (isPlainObject(body)) {
      for (const field of locator.fields) {
        const value = body[field]
        if (typeof value === 'string' && value !== '') hits.push({ kind: 'json-body', key: field, value })
        // PB-26b: a field may carry a LIST of ids — better-sidebar's sidechat
        // ws watch frame sends `{"op":"watch","threadIds":[...]}`. Every
        // non-empty string element is one hit under the same field key, so
        // classify/rewrite treat the batch exactly like repeated query
        // values: every id virtual → remote, one mixed in → refuse.
        else if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === 'string' && item !== '') hits.push({ kind: 'json-body', key: field, value: item })
          }
        }
      }
    }
  }
  return hits
}

export type ServerTargetVerdict =
  | { kind: 'local' }
  | { kind: 'remote'; serverId: string }
  | { kind: 'invalid' }

const INVALID_SERVER_TARGET_RE = /[\s~\x00-\x1f\x7f-\x9f]/u

export function isValidServerTargetId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= 128
    && !INVALID_SERVER_TARGET_RE.test(value)
  )
}

export function locateServerTarget(
  locator: { readonly in: 'server'; readonly from: 'query' | 'header'; readonly name: string },
  search: URLSearchParams,
  headers: Record<string, string | string[] | undefined>,
): ServerTargetVerdict {
  if (locator.from === 'query') {
    const values = search.getAll(locator.name)
    if (values.length === 0) return { kind: 'local' }
    if (values.length > 1) return { kind: 'invalid' }
    const raw = values[0]!
    if (raw === '') return { kind: 'local' }
    return isValidServerTargetId(raw) ? { kind: 'remote', serverId: raw } : { kind: 'invalid' }
  }
  const raw = headers[locator.name]
  if (raw === undefined) return { kind: 'local' }
  if (Array.isArray(raw)) return { kind: 'invalid' }
  if (raw.trim() === '') return { kind: 'local' }
  return isValidServerTargetId(raw) ? { kind: 'remote', serverId: raw } : { kind: 'invalid' }
}

/** The remote/local verdict of one request (the design's rule, verbatim):
 * every located id virtual → remote; none located, or none virtual →
 * local; a MIX of virtual and plain ids → the request is malformed for the
 * bridge and refuses rather than guessing which half travels. */
export type AdapterRemoteVerdict =
  | { kind: 'remote'; hits: AdapterIdHit[] }
  | { kind: 'local' }
  | { kind: 'mixed' }

export function classifyAdapterRequest(route: NormalizedAdapterRoute, pathname: string, search: URLSearchParams, body: unknown): AdapterRemoteVerdict {
  const hits = locateAdapterIds(route, pathname, search, body)
  if (hits.length === 0) return { kind: 'local' }
  const virtual = hits.map((hit) => isVirtual(hit.value))
  if (virtual.every(Boolean)) return { kind: 'remote', hits }
  if (virtual.every((entry) => !entry)) return { kind: 'local' }
  return { kind: 'mixed' }
}

/** What {@link rewriteAdapterRequest} produces: the request coordinates
 * with every located virtual id swapped for its real half. */
export interface AdapterRewrite {
  pathname: string
  query: URLSearchParams
  /** The re-serialized JSON body for a body-locating route that arrived
   * with a body; `undefined` when there is nothing to re-serialize. */
  bodyText: string | undefined
}

/** Swap every located virtual id for its real half (the pure client-half
 * rewrite): the query is re-serialized, the path segment re-encoded, the
 * JSON body re-serialized. The re-encode direction is the wire contract —
 * `encodeURIComponent` of the real id is what the server decodes again. */
export function rewriteAdapterRequest(
  route: NormalizedAdapterRoute,
  pathname: string,
  search: URLSearchParams,
  body: unknown,
  hits: AdapterIdHit[],
  realIdOf: (virtualId: string) => string,
): AdapterRewrite {
  const rewrittenQuery = new URLSearchParams(search)
  let rewrittenPathname = pathname
  let bodyText: string | undefined
  // The body copy is made ONCE: several fields of one body can locate ids,
  // and re-copying per hit would drop every earlier field's rewrite.
  let bodyCopy: Record<string, unknown> | undefined
  for (const hit of hits) {
    const parts = fromVirtual(hit.value)
    if (parts === undefined) continue
    const real = realIdOf(hit.value)
    if (hit.kind === 'query') {
      rewrittenQuery.set(hit.key!, real)
    } else if (hit.kind === 'path-segment') {
      const prefixDepth = route.path.split('/').length - 1
      const segments = rewrittenPathname.split('/')
      segments[prefixDepth + 1 + (route.locator as { index: number }).index] = encodeURIComponent(real)
      rewrittenPathname = segments.join('/')
    } else {
      if (bodyCopy === undefined && isPlainObject(body)) bodyCopy = { ...body }
      if (bodyCopy !== undefined) {
        const current = bodyCopy[hit.key!]
        // PB-26b: an array field rewrites IN PLACE, element for element —
        // only the entries equal to this hit's located value swap for their
        // real halves, so a mixed batch of ids keeps its shape and order.
        if (Array.isArray(current)) {
          bodyCopy[hit.key!] = current.map((item) => (item === hit.value ? real : item))
        } else {
          bodyCopy[hit.key!] = real
        }
        bodyText = JSON.stringify(bodyCopy)
      }
    }
  }
  return { pathname: rewrittenPathname, query: rewrittenQuery, bodyText }
}

/** Whether the adapter still owns its plugin's registry entry, or a
 * cooperative declaration (the plugin's OWN `zenRemote.bridge(...)`, which
 * always wins) has taken the seat since: an entry with a different digest
 * means the adapter yielded. */
export function adapterOwnsRegistryEntry(adapter: NormalizedAdapter, registryEntry: { version: string; digest: string } | undefined): boolean {
  return registryEntry !== undefined && registryEntry.digest === adapter.digest && registryEntry.version === adapter.declaration.version
}

/** The largest JSON answer the client half will buffer for a response
 * rewrite: past this the body passes through untouched (8 MB). */
export const MAX_ADAPTER_RESPONSE_BUFFER_BYTES = 8 * 1024 * 1024

/** Response headers an ADAPTER answer may carry through VERBATIM, beyond
 * the three every bridged forward passes (content-type, content-length,
 * cache-control): the better-sidebar HTML preview ships a `content-
 * security-policy` sandbox, downloads carry `content-disposition`, and
 * `/sidebar/file` & `/sidebar/html` carry range and hardening headers
 * (`x-content-type-options`, `referrer-policy`) — stripping those weakens or
 * breaks the panels the adapter exists to serve. Cooperative declaration
 * routes keep the three-header behavior. */
export const ADAPTER_RESPONSE_HEADER_ALLOWLIST = [
  'content-security-policy',
  'content-disposition',
  'etag',
  'last-modified',
  'accept-ranges',
  'content-range',
  'x-content-type-options',
  'referrer-policy',
] as const
