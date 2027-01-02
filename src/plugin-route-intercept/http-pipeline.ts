/**
 * Unified HTTP proxy pipeline & shared diagnostics/refusal context for
 * plugin route interception.
 */

import { IncomingMessage, ServerResponse, type OutgoingHttpHeader, type OutgoingHttpHeaders } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import type { RelayClient } from '../relay-client.js'
import type { BridgeStatus, NormalizedBridgeRoute } from '../plugin-bridge.js'
import {
  BRIDGE_SAFE_RESPONSE_HEADERS,
  isValidBridgeRequestHeaderName,
  routeLocatorOf,
  routeMaxBodyOf,
  routeMethodsOf,
  routePrefixOf,
  routeUpgradesOf,
  sanitizeForwardedHeaderValue,
} from '../plugin-bridge.js'
import type { AdapterIdHit, NormalizedAdapter, NormalizedAdapterRoute } from '../plugin-adapter-core.js'
import { MAX_ADAPTER_RESPONSE_BUFFER_BYTES } from '../plugin-adapter-core.js'
import { fromVirtual, isVirtual, toVirtual } from '../virtual-id.js'
import { isPlainObject as isRecord } from '../plain-object.js'
import type {
  InstallPluginRouteInterceptOptions,
  OriginalHttpHandler,
  OriginalResource,
  PluginRouteFailureRecord,
  PluginRouteInterceptDiagnostics,
  ProxyContext,
  WebServerShapeCheck,
} from './types.js'

const MAX_FAILURES = 10
const DEFAULT_REFUSAL_LOG_WINDOW_MS = 5 * 60_000
const DEFAULT_REFUSAL_TELEMETRY_WINDOW_MS = 5 * 60_000
const SAFE_RESPONSE_HEADER_SET: ReadonlySet<string> = new Set(BRIDGE_SAFE_RESPONSE_HEADERS)

export function extractDeclaredRequestHeaders(
  reqHeaders: Record<string, string | string[] | undefined>,
  declaredNames: readonly string[],
  excludeHeader?: string,
): Record<string, string> | undefined {
  if (declaredNames.length === 0) return undefined
  let out: Record<string, string> | undefined
  for (const name of declaredNames) {
    if (excludeHeader !== undefined && name === excludeHeader) continue
    if (!isValidBridgeRequestHeaderName(name)) continue
    const value = sanitizeForwardedHeaderValue(reqHeaders[name])
    if (value !== undefined) {
      if (out === undefined) out = {}
      out[name] = value
    }
  }
  return out
}

function pickSafeResponseHeaders(
  headers: Headers,
  declaredNames: readonly string[] | undefined,
): Record<string, string> {
  if (declaredNames === undefined || declaredNames.length === 0) return {}
  const picked: Record<string, string> = {}
  for (const name of declaredNames) {
    if (!SAFE_RESPONSE_HEADER_SET.has(name)) continue
    const value = headers.get(name)
    if (value !== null) picked[name] = value
  }
  return picked
}

export function deepRewriteIds(
  value: unknown,
  known: ReadonlyMap<string, string>,
  knownIds: ReadonlySet<string> | undefined,
  serverId: string,
): unknown {
  if (typeof value === 'string') {
    const mapped = known.get(value)
    if (mapped !== undefined) return mapped
    if (knownIds !== undefined && !isVirtual(value) && knownIds.has(value)) return toVirtual(serverId, value)
    return value
  }
  if (Array.isArray(value)) return value.map((item) => deepRewriteIds(item, known, knownIds, serverId))
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = deepRewriteIds(item, known, knownIds, serverId)
    return out
  }
  return value
}

function parseRewriteSegment(segment: string): { key: string; arrayDepth: number } {
  let end = segment.length
  let arrayDepth = 0
  while (end >= 2 && segment.slice(end - 2, end) === '[]') {
    arrayDepth += 1
    end -= 2
  }
  return { key: segment.slice(0, end), arrayDepth }
}

function rewriteAtArrayLeaf(node: unknown, depth: number, serverId: string, minted: Set<string>): void {
  if (!Array.isArray(node)) return
  if (depth === 1) {
    for (let i = 0; i < node.length; i += 1) {
      const value: unknown = node[i]
      if (typeof value === 'string' && value !== '' && !isVirtual(value)) {
        const virtualId = toVirtual(serverId, value)
        node[i] = virtualId
        minted.add(virtualId)
      }
    }
    return
  }
  for (const item of node) {
    rewriteAtArrayLeaf(item, depth - 1, serverId, minted)
  }
}

function walkRewriteSegments(
  node: unknown,
  segments: readonly { key: string; arrayDepth: number }[],
  index: number,
  serverId: string,
  minted: Set<string>,
): void {
  const seg = segments[index]!
  if (seg.key === '' && seg.arrayDepth === 0) return
  const isLast = index === segments.length - 1
  if (isLast) {
    if (seg.arrayDepth === 0) {
      if (!isRecord(node) || !Object.hasOwn(node, seg.key)) return
      const value = node[seg.key]
      if (typeof value === 'string' && value !== '' && !isVirtual(value)) {
        const virtualId = toVirtual(serverId, value)
        node[seg.key] = virtualId
        minted.add(virtualId)
      }
      return
    }
    const target = seg.key === '' ? node : isRecord(node) && Object.hasOwn(node, seg.key) ? node[seg.key] : undefined
    rewriteAtArrayLeaf(target, seg.arrayDepth, serverId, minted)
    return
  }
  const next = seg.key === '' ? node : isRecord(node) && Object.hasOwn(node, seg.key) ? node[seg.key] : undefined
  if (seg.arrayDepth === 0) {
    if (next !== undefined) walkRewriteSegments(next, segments, index + 1, serverId, minted)
    return
  }
  const descend = (current: unknown, depth: number): void => {
    if (!Array.isArray(current)) return
    if (depth === 1) {
      for (const item of current) {
        walkRewriteSegments(item, segments, index + 1, serverId, minted)
      }
      return
    }
    for (const item of current) {
      descend(item, depth - 1)
    }
  }
  descend(next, seg.arrayDepth)
}

export function rewriteIdsAtFields(root: unknown, fields: readonly string[], serverId: string): string[] {
  const minted = new Set<string>()
  for (const field of fields) {
    if (field === '') continue
    const segments = field.split('.').map(parseRewriteSegment)
    walkRewriteSegments(root, segments, 0, serverId, minted)
  }
  return [...minted]
}

/** Pump a response body reader into the browser response with real
 * backpressure — the one discipline every verbatim passthrough runs. The
 * `close` listener settles the wait when the browser vanishes mid-body (a
 * lost drain event would otherwise hang the write loop). */
export async function writeChunksWithBackpressure(
  res: ServerResponse,
  chunks: readonly Buffer[],
): Promise<boolean> {
  for (const chunk of chunks) {
    if (res.destroyed) return false
    if (!res.write(chunk)) {
      if (res.destroyed) return false
      await new Promise<void>((resolve) => {
        const settled = (): void => {
          res.off('drain', settled)
          res.off('close', settled)
          resolve()
        }
        res.once('drain', settled)
        res.once('close', settled)
      })
      if (res.destroyed) return false
    }
  }
  return !res.destroyed
}

export async function pumpResponse(
  res: ServerResponse,
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?: (reason?: unknown) => Promise<void> },
): Promise<void> {
  while (!res.destroyed) {
    const { done, value } = await reader.read()
    if (done) break
    if (res.destroyed) {
      await reader.cancel?.().catch(() => {})
      break
    }
    if (!res.write(value)) {
      if (res.destroyed) {
        await reader.cancel?.().catch(() => {})
        break
      }
      await new Promise<void>((resolve) => {
        const settled = (): void => {
          res.off('drain', settled)
          res.off('close', settled)
          resolve()
        }
        res.once('drain', settled)
        res.once('close', settled)
      })
      if (res.destroyed) {
        await reader.cancel?.().catch(() => {})
        break
      }
    }
  }
  if (res.destroyed) {
    await reader.cancel?.().catch(() => {})
  }
}

/** //a rewriteIds route's JSON answer — buffered whole
 * (the 8 MB adapter cap), deep-scanned with the request's own real→virtual
 * mapping PLUS the known-real-session inventory (read live by the caller),
 * plus, when the route declared field paths, the position rewrite on those
 * paths, re-serialized with a corrected content-length. Past the cap, a
 * non-JSON content type, or a parse failure the answer passes through
 * untouched (the adapter discipline): a rewrite is strictly
 * better-than-nothing, never a reason to mangle or refuse an answer. The
 * caller has already handled the relay's refusal marker — this owns the
 * entire normal answer. the virtual ids the position rewrite minted
 * are reported through `onMinted` — at most once per answer, only when there
 * are any, and only after the rewritten body is what the browser receives
 * (a serialization failure passes the original bytes and reports nothing). */
export async function answerRewriteIds(
  res: ServerResponse,
  response: Response,
  known: ReadonlyMap<string, string>,
  fields: readonly string[] | undefined,
  serverId: string,
  knownIds: ReadonlySet<string> | undefined,
  onMinted: ((virtualIds: readonly string[]) => void) | undefined,
  responseHeaders?: readonly string[],
): Promise<void> {
  const contentType = response.headers.get('content-type')
  const verbatimHeaders = {
    ...(contentType !== null ? { 'content-type': contentType } : {}),
    ...(response.headers.get('content-length') !== null ? { 'content-length': response.headers.get('content-length')! } : {}),
    ...(response.headers.get('cache-control') !== null ? { 'cache-control': response.headers.get('cache-control')! } : {}),
    ...pickSafeResponseHeaders(response.headers, responseHeaders),
  }
  const reader = response.body?.getReader()
  if (reader === undefined || contentType === null || !contentType.includes('application/json')) {
    res.writeHead(response.status, verbatimHeaders)
    if (reader !== undefined) await pumpResponse(res, reader)
    res.end()
    return
  }
  const chunks: Buffer[] = []
  let size = 0
  let overflow = false
  while (true) {
    if (res.destroyed) {
      await reader.cancel().catch(() => {})
      return
    }
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    // The over-cap chunk ITSELF is body content — it lands in the
    // passthrough buffer too; only the REWRITE is cancelled.
    chunks.push(Buffer.from(value))
    if (size > MAX_ADAPTER_RESPONSE_BUFFER_BYTES) {
      overflow = true
      break
    }
  }
  if (res.destroyed) {
    await reader.cancel().catch(() => {})
    return
  }
  if (overflow) {
    res.writeHead(response.status, verbatimHeaders)
    if (await writeChunksWithBackpressure(res, chunks)) {
      await pumpResponse(res, reader)
      if (!res.destroyed) res.end()
    } else {
      await reader.cancel().catch(() => {})
    }
    return
  }
  const text = Buffer.concat(chunks).toString('utf8')
  let outBody: Buffer
  let minted: string[] = []
  try {
    const scanned = deepRewriteIds(JSON.parse(text), known, knownIds, serverId)
    if (fields !== undefined) minted = rewriteIdsAtFields(scanned, fields, serverId)
    outBody = Buffer.from(JSON.stringify(scanned), 'utf8')
  } catch {
    // Not JSON after all (or the scan hit something unserializable): the
    // original bytes pass through, length recomputed for the corrected
    // header set.
    outBody = Buffer.from(text, 'utf8')
    res.writeHead(response.status, { ...verbatimHeaders, 'content-length': String(outBody.length) })
    res.end(outBody)
    return
  }
  res.writeHead(response.status, { ...verbatimHeaders, 'content-length': String(outBody.length) })
  res.end(outBody)
  if (minted.length > 0 && onMinted !== undefined) {
    try {
      onMinted(minted)
    } catch {
      // Bookkeeping for the sidebar — never a reason to fail an answer
      // the browser already has.
    }
  }
}

export function bridgeRouteAsAdapterRoute(route: NormalizedBridgeRoute): NormalizedAdapterRoute {
  return {
    path: route.path,
    match: routePrefixOf(route) ? 'prefix' : 'exact',
    methods: routeMethodsOf(route),
    locator: routeLocatorOf(route),
    maxBody: routeMaxBodyOf(route),
    stream: route.stream,
    upgrade: routeUpgradesOf(route),
    local: false,
  }
}

export function handlerOf(route: unknown): OriginalHttpHandler | undefined {
  return route !== undefined && isRecord(route) && typeof (route as { handler?: unknown }).handler === 'function'
    ? (route as { handler: OriginalHttpHandler }).handler
    : undefined
}

export function resourceOf(route: unknown): OriginalResource | undefined {
  return route !== undefined && isRecord(route) && typeof (route as { resource?: unknown }).resource === 'function'
    ? (route as { resource: OriginalResource }).resource
    : undefined
}

export async function streamCooperativeResponse(params: {
  ctx: ProxyContext
  res: ServerResponse
  response: Response
  plugin: string
  serverId: string
  rewriteIds: boolean
  rewriteFields: readonly string[] | undefined
  responseHeaders?: readonly string[]
  idMapping: ReadonlyMap<string, string>
}): Promise<void> {
  const { ctx, res, response, plugin, serverId, rewriteIds, rewriteFields, responseHeaders, idMapping } = params
  const refusal = response.headers.get('x-zen-remote-error')
  if (refusal !== null) {
    await response.body?.cancel().catch(() => {})
    ctx.answerUnbridged(res, plugin, refusal)
    return
  }
  if (rewriteIds) {
    await answerRewriteIds(
      res,
      response,
      idMapping,
      rewriteFields,
      serverId,
      ctx.knownRealIdsOfServer(serverId),
      ctx.onMintedVirtualIds,
      responseHeaders,
    )
    return
  }
  const contentType = response.headers.get('content-type')
  const contentLength = response.headers.get('content-length')
  const cacheControl = response.headers.get('cache-control')
  res.writeHead(response.status, {
    ...(contentType !== null ? { 'content-type': contentType } : {}),
    ...(contentLength !== null ? { 'content-length': contentLength } : {}),
    ...(cacheControl !== null ? { 'cache-control': cacheControl } : {}),
    ...pickSafeResponseHeaders(response.headers, responseHeaders),
  })
  const reader = response.body?.getReader()
  if (reader !== undefined) await pumpResponse(res, reader)
  res.end()
}

export function createProxyContext(
  options: InstallPluginRouteInterceptOptions,
  getShape: () => WebServerShapeCheck,
): ProxyContext {
  const { registry, log, debug } = options
  const staticAdapters = options.adapters ?? []
  const getAdapters = options.getAdapters ?? (() => staticAdapters)
  const getCurrentSession = options.getCurrentSession
  const getKnownRealIds = options.getKnownRealIds
  const onMintedVirtualIds = options.onMintedVirtualIds
  const { relay, getServerId, getStatus } = options
  const { getRelayForServer, getStatusForServer, getKnownRealIdsForServer } = options
  if (
    (getRelayForServer === undefined && (relay === undefined || getServerId === undefined))
    || (getStatusForServer === undefined && getStatus === undefined)
  ) {
    throw new Error('installPluginRouteIntercept requires either `relay` + `getServerId` + `getStatus` (single server) or `getRelayForServer` + `getStatusForServer` (pool)')
  }
  const singleRelay = relay as RelayClient
  const singleGetServerId = getServerId as () => string | undefined
  const singleGetStatus = getStatus as () => BridgeStatus[]
  const relayOfServer = (serverId: string): RelayClient | undefined =>
    getRelayForServer !== undefined ? getRelayForServer(serverId) : serverId === singleGetServerId() ? singleRelay : undefined
  const statusesOfServer = (serverId: string): BridgeStatus[] =>
    getStatusForServer !== undefined ? getStatusForServer(serverId) : singleGetStatus()
  const knownRealIdsOfServer = (serverId: string): ReadonlySet<string> | undefined =>
    getKnownRealIdsForServer !== undefined ? getKnownRealIdsForServer(serverId) : getKnownRealIds?.()
  const serverOfHits = (hits: readonly AdapterIdHit[]): { serverId: string; relay: RelayClient } | 'bad-query' | 'server-changed' => {
    let located: { serverId: string; relay: RelayClient } | undefined
    for (const idHit of hits) {
      const parts = fromVirtual(idHit.value)
      if (parts === undefined || parts.id === '') return 'bad-query'
      if (located === undefined) {
        const target = relayOfServer(parts.serverId)
        if (target === undefined) return 'server-changed'
        located = { serverId: parts.serverId, relay: target }
      } else if (parts.serverId !== located.serverId) {
        return 'server-changed'
      }
    }
    return located ?? 'bad-query'
  }
  const loopbackSecretBytes = typeof options.loopbackSecret === 'string' && options.loopbackSecret !== ''
    ? Buffer.from(options.loopbackSecret, 'utf8')
    : undefined
  const isLoopbackSecretValid = (rawHeader: string | string[] | undefined): boolean => {
    if (loopbackSecretBytes === undefined) return false
    const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
    if (typeof candidate !== 'string' || candidate === '') return false
    const candidateBytes = Buffer.from(candidate, 'utf8')
    if (candidateBytes.length !== loopbackSecretBytes.length) return false
    return timingSafeEqual(candidateBytes, loopbackSecretBytes)
  }
  const isLoopbackBypass = (req: { headers: Record<string, string | string[] | undefined> }): boolean => {
    if (!isLoopbackSecretValid(req.headers['x-zen-remote-loopback'])) return false
    delete req.headers['x-zen-remote-loopback']
    return true
  }
  let installed = true
  let forwarded = 0
  let refused = 0
  let adapterForwarded = 0
  let adapterResponseRewrites = 0
  let adapterResponsePassthroughs = 0
  let tunnelsCurrent = 0
  let tunnelsOpened = 0
  let tunnelsClosed = 0
  const refusalsByReason: Record<string, number> = Object.create(null)
  const recentFailures: PluginRouteFailureRecord[] = []
  const refusalLogWindowMs =
    options.refusalLogWindowMs !== undefined && Number.isFinite(options.refusalLogWindowMs) && options.refusalLogWindowMs >= 0
      ? options.refusalLogWindowMs
      : DEFAULT_REFUSAL_LOG_WINDOW_MS
  const refusalTelemetryWindowMs =
    options.refusalTelemetryWindowMs !== undefined && Number.isFinite(options.refusalTelemetryWindowMs) && options.refusalTelemetryWindowMs >= 0
      ? options.refusalTelemetryWindowMs
      : DEFAULT_REFUSAL_TELEMETRY_WINDOW_MS
  const now = options.now ?? Date.now
  const refusalLogGate = new Map<string, { lastLoggedAt: number; suppressed: number }>()
  const refusalTelemetryWsGate = new Map<string, number>()
  const emitTelemetryRefusal = (reason: string): void => {
    try { options.onTelemetryRefusal?.(reason) } catch {}
  }
  const emitTelemetryWsRefusal = (plugin: string, reason: string): void => {
    if (options.onTelemetryRefusal === undefined) return
    if (refusalTelemetryWindowMs <= 0) {
      emitTelemetryRefusal(reason)
      return
    }
    const ts = now()
    const key = `${plugin}:${reason}`
    const lastAt = refusalTelemetryWsGate.get(key)
    if (lastAt === undefined || ts - lastAt >= refusalTelemetryWindowMs || ts < lastAt) {
      refusalTelemetryWsGate.set(key, ts)
      emitTelemetryRefusal(reason)
    }
  }
  const logRefusal = (kind: 'route' | 'upgrade', plugin: string, reason: string): void => {
    const format = kind === 'route' ? 'plugin route refused for %s: %s' : 'plugin upgrade refused for %s: %s'
    if (refusalLogWindowMs <= 0) {
      log?.(format, plugin, reason)
      return
    }
    const ts = now()
    const key = `${kind}:${plugin}:${reason}`
    const existing = refusalLogGate.get(key)
    if (existing === undefined || ts - existing.lastLoggedAt >= refusalLogWindowMs || ts < existing.lastLoggedAt) {
      const priorSuppressed = existing?.suppressed ?? 0
      refusalLogGate.set(key, { lastLoggedAt: ts, suppressed: 0 })
      if (priorSuppressed > 0) {
        log?.(`${format} (suppressed %d repeats)`, plugin, reason, priorSuppressed)
      } else {
        log?.(format, plugin, reason)
      }
      return
    }
    existing.suppressed += 1
    debug?.(format, plugin, reason)
  }
  const recordRefusal = (plugin: string, reason: string, emitTelemetry = true): void => {
    refused += 1
    refusalsByReason[reason] = (refusalsByReason[reason] ?? 0) + 1
    if (recentFailures.length >= MAX_FAILURES) recentFailures.shift()
    recentFailures.push({ time: new Date().toISOString(), plugin, reason })
    if (emitTelemetry) emitTelemetryRefusal(reason)
  }
  const answerUnbridged = (res: ServerResponse, plugin: string, reason: string): void => {
    recordRefusal(plugin, reason)
    logRefusal('route', plugin, reason)
    res.setHeader('x-zen-remote', 'unbridged')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.writeHead(503)
    res.end(JSON.stringify({ ok: false, error: { code: 'zr-plugin-unbridged', reason, plugin } }))
  }
  const answerUnbridgedSocket = (socket: Socket, plugin: string, reason: string): void => {
    recordRefusal(plugin, reason, false)
    logRefusal('upgrade', plugin, reason)
    emitTelemetryWsRefusal(plugin, reason)
    const body = Buffer.from(JSON.stringify({ ok: false, error: { code: 'zr-plugin-unbridged', reason, plugin } }), 'utf8')
    try {
      socket.write(
        'HTTP/1.1 503 Service Unavailable\r\n' +
          'x-zen-remote: unbridged\r\n' +
          'content-type: application/json; charset=utf-8\r\n' +
          `content-length: ${body.length}\r\n` +
          'connection: close\r\n' +
          '\r\n',
      )
      socket.end(body)
    } catch {}
  }
  const refuseUpgradedSocket = (socket: Socket, plugin: string, reason: string): void => {
    recordRefusal(plugin, reason, false)
    logRefusal('upgrade', plugin, reason)
    emitTelemetryWsRefusal(plugin, reason)
    try { socket.destroy() } catch {}
  }
  const answerBodyTooLarge = (res: ServerResponse, plugin: string): void => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.writeHead(413)
    res.end(JSON.stringify({ ok: false, error: { code: 'zr-plugin-body-too-large' } }))
    recordRefusal(plugin, 'body-too-large')
  }
  const handleHttpProxyError = (params: {
    res: ServerResponse
    plugin: string
    error: unknown
    bodyGateFailed: boolean
    aborted: boolean
  }): void => {
    const { res, plugin, error, bodyGateFailed, aborted } = params
    if (bodyGateFailed && !res.headersSent) {
      answerBodyTooLarge(res, plugin)
      return
    }
    if (aborted || res.destroyed || res.headersSent) {
      try { res.destroy() } catch {}
      return
    }
    const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : 'offline'
    answerUnbridged(res, plugin, code === 'aborted' ? 'offline' : code)
  }
  const callOriginalHttp = async (
    handler: OriginalHttpHandler,
    req: IncomingMessage,
    res: ServerResponse,
    peer: unknown,
  ): Promise<void> => {
    if (peer !== undefined) await handler(req, res, peer)
    else await handler(req, res)
  }
  const passthroughOr404 = async (
    originalHandler: OriginalHttpHandler | undefined,
    req: IncomingMessage,
    res: ServerResponse,
    peer: unknown,
  ): Promise<void> => {
    if (originalHandler !== undefined) {
      await callOriginalHttp(originalHandler, req, res, peer)
      return
    }
    res.writeHead(404)
    res.end()
  }
  return {
    get adapters(): readonly NormalizedAdapter[] {
      return getAdapters()
    },
    registry,
    getCurrentSession,
    onMintedVirtualIds,
    log,
    debug,
    isInstalled: () => installed,
    setInstalled: (value: boolean) => { installed = value },
    incForwarded: () => { forwarded += 1 },
    incAdapterForwarded: () => { adapterForwarded += 1 },
    incAdapterResponseRewrites: () => { adapterResponseRewrites += 1 },
    incAdapterResponsePassthroughs: () => { adapterResponsePassthroughs += 1 },
    noteTunnelOpened: () => { tunnelsOpened += 1; tunnelsCurrent += 1 },
    noteTunnelClosed: () => { tunnelsClosed += 1; tunnelsCurrent = Math.max(0, tunnelsCurrent - 1) },
    relayOfServer,
    statusesOfServer,
    knownRealIdsOfServer,
    serverOfHits,
    isLoopbackSecretValid,
    isLoopbackBypass,
    recordRefusal,
    logRefusal,
    emitTelemetryWsRefusal,
    answerUnbridged,
    answerUnbridgedSocket,
    refuseUpgradedSocket,
    answerBodyTooLarge,
    handleHttpProxyError,
    callOriginalHttp,
    passthroughOr404,
    diagnostics: (): PluginRouteInterceptDiagnostics => ({
      installed,
      shape: getShape(),
      forwarded,
      refused,
      refusalsByReason: { ...refusalsByReason },
      recentFailures: [...recentFailures],
      adapterForwarded,
      adapterResponseRewrites,
      adapterResponsePassthroughs,
      tunnelsCurrent,
      tunnelsOpened,
      tunnelsClosed,
    }),
  }
}

function toUint8Array(chunk: unknown, encoding?: unknown): Uint8Array | undefined {
    if (chunk instanceof Uint8Array) {
      return chunk.byteLength === 0 ? undefined : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    }
    if (typeof chunk === 'string') {
      const buf = typeof encoding === 'string' ? Buffer.from(chunk, encoding as BufferEncoding) : Buffer.from(chunk)
      return buf.byteLength === 0 ? undefined : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    return undefined
  }

export class ResourceBridgeResponse extends ServerResponse {
    private bridgeHeadersSent = false
    private bridgeEnded = false
    private bridgeDestroyed = false
    private bridgeClosed = false
    private bridgeWaitingDrain = false
    private readonly bridgeHeaders = new Headers()
    private bridgeController: ReadableStreamDefaultController<Uint8Array> | undefined
    private bridgeSettled = false
    private readonly onHeadReady: (status: number, headers: Headers, bridgeRes: ResourceBridgeResponse) => void

    constructor(
      req: IncomingMessage,
      onHeadReady: (status: number, headers: Headers, bridgeRes: ResourceBridgeResponse) => void,
    ) {
      super(req)
      this.onHeadReady = onHeadReady
      Object.defineProperties(this, {
        headersSent: { get: () => this.bridgeHeadersSent, configurable: true },
        writableEnded: { get: () => this.bridgeEnded, configurable: true },
        destroyed: { get: () => this.bridgeDestroyed, configurable: true },
      })
    }

    attachStreamController(controller: ReadableStreamDefaultController<Uint8Array>): void {
      this.bridgeController = controller
    }

    onStreamPull(): void {
      if (
        this.bridgeWaitingDrain &&
        !this.bridgeClosed &&
        !this.bridgeDestroyed &&
        (this.bridgeController?.desiredSize ?? 0) > 0
      ) {
        this.bridgeWaitingDrain = false
        this.emit('drain')
      }
    }

    onStreamCancel(): void {
      this.bridgeClosed = true
      this.bridgeWaitingDrain = false
      this.destroy()
    }

    finishIfOpen(): void {
      if (this.bridgeClosed || this.bridgeDestroyed) return
      this.bridgeClosed = true
      this.bridgeWaitingDrain = false
      try {
        this.bridgeController?.close()
      } catch {
      }
    }

    private enqueueChunk(chunk: unknown, encoding?: unknown): boolean {
      if (this.bridgeClosed || this.bridgeDestroyed || this.bridgeController === undefined) return true
      const bytes = toUint8Array(chunk, encoding)
      if (bytes === undefined) return true
      try {
        this.bridgeController.enqueue(bytes)
      } catch {
        this.bridgeClosed = true
        this.bridgeWaitingDrain = false
        return true
      }
      if ((this.bridgeController.desiredSize ?? 0) <= 0) {
        this.bridgeWaitingDrain = true
        return false
      }
      return true
    }

    closeNullBody(): void {
      if (this.bridgeDestroyed) return
      this.bridgeClosed = true
      this.bridgeWaitingDrain = false
      this.bridgeDestroyed = true
      this.emit('close')
    }

    override setHeader(name: string, value: string | number | readonly string[]): this {
      if (Array.isArray(value)) {
        this.bridgeHeaders.delete(name)
        for (const item of value) this.bridgeHeaders.append(name, String(item))
      } else {
        this.bridgeHeaders.set(name, String(value))
      }
      return this
    }

    override writeHead(
      statusCode: number,
      statusMessage?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
      headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
    ): this {
      this.statusCode = statusCode
      const headerBag = typeof statusMessage === 'object' && statusMessage !== null ? statusMessage : headers
      if (Array.isArray(headerBag)) {
        for (let i = 0; i + 1 < headerBag.length; i += 2) {
          const name = headerBag[i]
          const value = headerBag[i + 1]
          if (typeof name === 'string' && value !== undefined) {
            this.setHeader(name, Array.isArray(value) ? value.map(String) : String(value))
          }
        }
      } else if (headerBag !== undefined) {
        for (const [name, value] of Object.entries(headerBag)) {
          if (value !== undefined) this.setHeader(name, value)
        }
      }
      this.emitBridgeHead()
      return this
    }

    override write(chunk: unknown, encoding?: unknown, cb?: unknown): boolean {
      this.emitBridgeHead()
      let ok = true
      if (chunk !== undefined && chunk !== null) {
        ok = this.enqueueChunk(chunk, typeof encoding === 'function' ? undefined : encoding)
      }
      if (typeof encoding === 'function') encoding()
      else if (typeof cb === 'function') cb()
      return ok
    }

    override end(chunk?: unknown, encoding?: unknown, cb?: unknown): this {
      this.emitBridgeHead()
      if (typeof chunk === 'function') {
        this.bridgeEnded = true
        this.finishIfOpen()
        chunk()
        return this
      }
      if (chunk !== undefined && chunk !== null) {
        this.enqueueChunk(chunk, typeof encoding === 'function' ? undefined : encoding)
      }
      this.bridgeEnded = true
      this.finishIfOpen()
      if (typeof encoding === 'function') encoding()
      else if (typeof cb === 'function') cb()
      return this
    }

    override destroy(error?: Error): this {
      if (this.bridgeDestroyed) return this
      this.bridgeDestroyed = true
      this.bridgeWaitingDrain = false
      if (!this.bridgeClosed && !this.bridgeEnded) {
        this.bridgeClosed = true
        try {
          this.bridgeController?.error(error ?? new Error('Response stream aborted'))
        } catch {
        }
      }
      this.emit('close')
      return this
    }

    abortBridge(): void {
      this.destroy()
    }

    private emitBridgeHead(): void {
      if (this.bridgeHeadersSent || this.bridgeDestroyed) return
      this.bridgeHeadersSent = true
      if (!this.bridgeSettled) {
        this.bridgeSettled = true
        this.onHeadReady(this.statusCode, this.bridgeHeaders, this)
      }
    }
  }

export function wrapResourceSurrogate(
  ctx: ProxyContext,
  buildSurrogate: (
    originalHandler: OriginalHttpHandler,
  ) => OriginalHttpHandler,
  originalResource: OriginalResource,
): OriginalResource {
  return async (request: Request, peer?: unknown): Promise<Response> => {
      const invokeOriginal = (req: Request): Promise<Response> | Response =>
        peer !== undefined ? originalResource(req, peer) : originalResource(req)
      if (!ctx.isInstalled()) return invokeOriginal(request)
      const loopbackHeader = request.headers.get('x-zen-remote-loopback')
      if (loopbackHeader !== null && ctx.isLoopbackSecretValid(loopbackHeader)) {
        const headers = new Headers(request.headers)
        headers.delete('x-zen-remote-loopback')
        return invokeOriginal(new Request(request, { headers }))
      }
      if (request.signal.aborted) {
        const reason: unknown = request.signal.reason
        throw reason instanceof Error
          ? reason
          : new Error(typeof reason === 'string' && reason !== '' ? reason : 'Request aborted')
      }

      const parsedUrl = new URL(request.url, 'http://local')
      const syntheticHeaders: Record<string, string | string[] | undefined> = {}
      request.headers.forEach((value, name) => {
        const existing = syntheticHeaders[name]
        if (existing === undefined) syntheticHeaders[name] = value
        else if (Array.isArray(existing)) existing.push(value)
        else syntheticHeaders[name] = [existing, value]
      })
      const syntheticReq = new IncomingMessage(new Socket())
      syntheticReq.method = request.method
      syntheticReq.url = `${parsedUrl.pathname}${parsedUrl.search}`
      syntheticReq.headers = syntheticHeaders
      syntheticReq.push(null)

      let passthroughResponse: Response | undefined
      let resolveResponse!: (res: Response) => void
      let rejectResponse!: (err: unknown) => void
      const responsePromise = new Promise<Response>((resolve, reject) => {
        resolveResponse = resolve
        rejectResponse = reject
      })
      let settled = false
      const cleanupAbort = (): void => {
        request.signal.removeEventListener('abort', onAbort)
      }
      const syntheticRes = new ResourceBridgeResponse(syntheticReq, (statusCode, responseHeaders, bridgeRes) => {
        if (settled) return
        settled = true
        const body = request.method === 'HEAD' || statusCode === 204 || statusCode === 205 || statusCode === 304
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  bridgeRes.attachStreamController(controller)
                },
                pull() {
                  bridgeRes.onStreamPull()
                },
                cancel() {
                  bridgeRes.onStreamCancel()
                },
              },
              new ByteLengthQueuingStrategy({ highWaterMark: 16 * 1024 }),
            )
        resolveResponse(new Response(body, { status: statusCode, headers: responseHeaders }))
        if (body === null) {
          bridgeRes.closeNullBody()
        }
      })
      const onAbort = (): void => {
        syntheticRes.abortBridge()
      }
      if (request.signal.aborted) {
        onAbort()
      } else {
        request.signal.addEventListener('abort', onAbort, { once: true })
      }

      const surrogate = buildSurrogate(async (_req, _res, forwardedPeer) => {
        passthroughResponse = await (forwardedPeer !== undefined
          ? originalResource(request, forwardedPeer)
          : originalResource(request))
      })
      void Promise.resolve(surrogate(syntheticReq, syntheticRes, peer)).then(
        () => {
          cleanupAbort()
          if (passthroughResponse !== undefined && !settled) {
            settled = true
            resolveResponse(passthroughResponse)
          } else if (!settled) {
            settled = true
            if (syntheticRes.destroyed) {
              rejectResponse(new Error('Response stream aborted'))
            } else {
              syntheticRes.finishIfOpen()
              resolveResponse(new Response(null, { status: syntheticRes.statusCode }))
            }
          } else {
            syntheticRes.finishIfOpen()
          }
        },
        (err: unknown) => {
          cleanupAbort()
          const error = err instanceof Error ? err : new Error(String(err))
          syntheticRes.destroy(error)
          if (!settled) {
            settled = true
            rejectResponse(err)
          }
        },
      )
      return responsePromise
    }
}
