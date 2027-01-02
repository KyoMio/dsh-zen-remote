import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { pluginBridgeError, responseJson } from './http.js'
import { adapterPathMatches, adapterTailShapeViolation, locateAdapterIds, type NormalizedAdapterRoute } from './plugin-adapter-core.js'
import {
  evaluateBridgePolicy,
  isValidBridgeRequestHeaderName,
  matchPluginIdentity,
  pluginCompatFields,
  routeLocatorOf,
  routeMaxBodyOf,
  routeMethodsOf,
  routePrefixOf,
  routeRequestHeadersOf,
  routeUpgradesOf,
  sanitizeForwardedHeaderValue,
} from './plugin-bridge.js'
import type {
  BridgePolicyEvaluator,
  BridgeRegistry,
  NormalizedBridgeRoute,
  NormalizedDeclaration,
  PluginIdentityDescriptor,
} from './plugin-bridge.js'
import type { PluginLoopback } from './plugin-loopback.js'
import { isPlainObject as isRecord } from './plain-object.js'
import { ChunkedByteQueue } from './chunked-byte-queue.js'
import { parseRfc6455FramesFromQueue as parseSharedRfc6455FramesFromQueue } from './rfc6455-frame-parser.js'

/** The shared validation verdict for the two plugin routes (PB-3, reused by
 * the tunnel open in PB-10): the whole chain from the coordinate headers to
 * the consent wall, minus each route's own extras (the method check for
 * `v1/plugin`, the upgrade mark here). First failure wins, in this order.
 * `bufferedBody` carries a json-body route's request bytes (PB-24: the share
 * check must read the located id, so the body is consumed by validating) —
 * the loopback sends THIS buffer, never a re-read of the request. */
export type PluginCallValidation =
  | { ok: true; declaration: NormalizedDeclaration; route: NormalizedBridgeRoute; params: URLSearchParams; sessionId: string; normalizedQuery: string; bufferedBody?: Buffer }
  | { ok: false; status: number; code: string }

/** The json-body locator's body reader (PB-24): the caller owns the request
 * stream — `v1/plugin` buffers it bounded by the route's `maxBody` (413 past
 * the cap, mirroring the adapter half's discipline), the tunnel open omits
 * the reader entirely (an open request is empty-bodied by contract). Since
 * PB-26b that open-phase gap is fine for an `upgrade: true` route — its ids
 * ride the LATER WebSocket text frames and the send gate share-checks each
 * one — while a NON-upgrade json-body route still refuses at open: nothing
 * would ever own its ids. */
export type PluginCallBodyReader = (maxBody: number) => Promise<
  | { kind: 'body'; buffered: Buffer; parsed?: unknown }
  | { kind: 'over' }
  | { kind: 'corrupt' }
>

function asAdapterRoute(route: NormalizedBridgeRoute): NormalizedAdapterRoute {
  return {
    path: route.path,
    match: routePrefixOf(route) ? 'prefix' : 'exact',
    methods: routeMethodsOf(route),
    maxBody: routeMaxBodyOf(route),
    stream: route.stream,
    upgrade: routeUpgradesOf(route),
    locator: routeLocatorOf(route),
    local: false,
  }
}

export async function validatePluginCall(
  bridge: {
    registry: BridgeRegistry
    getConsent: (device?: string) => Record<string, boolean>
    evaluatePolicy?: BridgePolicyEvaluator
  },
  coords: {
    pluginName: string
    pluginVersion: string
    pluginDigest: string
    adapterCompat?: boolean
    routeTableDigest?: string
    surfaceDigest?: string
    backendDigest?: string
    routePath: string
    rawQuery: string
    method?: string
    upgrade?: boolean
  },
  isAccessible: (sessionId: string) => boolean,
  readJsonBody?: PluginCallBodyReader,
  device?: string,
): Promise<PluginCallValidation> {
  const declaration = bridge.registry.get(coords.pluginName)
  if (declaration === undefined) return { ok: false, status: 404, code: 'plugin-unknown' }
  const clientIdentity: PluginIdentityDescriptor = {
    version: coords.pluginVersion,
    digest: coords.pluginDigest,
    ...pluginCompatFields(coords),
  }
  if (!matchPluginIdentity(declaration, clientIdentity).ok) {
    return { ok: false, status: 409, code: 'plugin-mismatch' }
  }
  const route = declaration.routes.find((candidate) => adapterPathMatches(asAdapterRoute(candidate), coords.routePath))
  if (route === undefined) return { ok: false, status: 404, code: 'route-undeclared' }
  if (adapterTailShapeViolation(asAdapterRoute(route), coords.routePath)) {
    return { ok: false, status: 400, code: 'bad-request' }
  }
  if (coords.upgrade !== true && coords.method !== undefined && !routeMethodsOf(route).includes(coords.method)) {
    return { ok: false, status: 405, code: 'method-undeclared' }
  }
  let params: URLSearchParams
  try {
    params = new URLSearchParams(coords.rawQuery)
  } catch {
    return { ok: false, status: 400, code: 'bad-query' }
  }
  const locator = routeLocatorOf(route)
  let sessionId: string
  let locatedIds: string[] = []
  let bufferedBody: Buffer | undefined
  if (locator.in === 'server') {
    if (route.scope !== 'server') return { ok: false, status: 400, code: 'bad-request' }
    if (locator.from === 'query') params.delete(locator.name)
    sessionId = ''
  } else if (locator.in === 'query') {
    const ids = params.getAll(locator.name)
    const queryId = ids.length === 1 ? ids[0] : undefined
    if (queryId === undefined || queryId === '') return { ok: false, status: 400, code: 'bad-query' }
    if (!isAccessible(queryId)) return { ok: false, status: 403, code: 'not-shared' }
    sessionId = queryId
    locatedIds = [queryId]
  } else if (locator.in === 'json-body' && readJsonBody === undefined && routeUpgradesOf(route)) {
    sessionId = ''
  } else {
    let parsedBody: unknown
    if (locator.in === 'json-body') {
      if (readJsonBody === undefined) return { ok: false, status: 400, code: 'bad-request' }
      const read = await readJsonBody(routeMaxBodyOf(route))
      if (read.kind === 'over') return { ok: false, status: 413, code: 'body-too-large' }
      if (read.kind === 'corrupt') return { ok: false, status: 400, code: 'bad-query' }
      bufferedBody = read.buffered
      parsedBody = read.parsed
    }
    const hits = locateAdapterIds(asAdapterRoute(route), coords.routePath, params, parsedBody)
    if (hits.length === 0) return { ok: false, status: 400, code: 'bad-request' }
    for (const hit of hits) {
      if (!isAccessible(hit.value)) return { ok: false, status: 403, code: 'not-shared' }
    }
    locatedIds = hits.map((hit) => hit.value)
    sessionId = hits[0].value
  }
  if (route.scope === 'server') {
    let consent: Record<string, boolean> = {}
    try {
      consent = bridge.getConsent(device)
    } catch {
      consent = {}
    }
    if (consent[coords.pluginName] !== true) return { ok: false, status: 403, code: 'consent-off' }
  }
  if (coords.upgrade === true && !routeUpgradesOf(route)) {
    return { ok: false, status: 404, code: 'route-undeclared' }
  }
  if (bridge.evaluatePolicy !== undefined) {
    const distinctIds = [...new Set(locatedIds)]
    const baseCtx = {
      plugin: declaration.plugin,
      version: declaration.version,
      scope: route.scope,
      method: coords.method ?? 'GET',
      path: coords.routePath,
      device: device ?? '',
      adapted: declaration.adapterCompat === true,
      upgrade: coords.upgrade === true,
    }
    if (distinctIds.length > 0) {
      for (const sid of distinctIds) {
        const policyVerdict = evaluateBridgePolicy(bridge.evaluatePolicy, { ...baseCtx, sessionId: sid })
        if (!policyVerdict.allow) {
          return { ok: false, status: 403, code: policyVerdict.reason }
        }
      }
    } else {
      const policyVerdict = evaluateBridgePolicy(bridge.evaluatePolicy, baseCtx)
      if (!policyVerdict.allow) {
        return { ok: false, status: 403, code: policyVerdict.reason }
      }
    }
  }
  return { ok: true, declaration, route, params, sessionId, normalizedQuery: params.toString(), ...(bufferedBody !== undefined ? { bufferedBody } : {}) }
}

/** Largest single downstream data LINE (base64 will inflate by 4/3 — the cap
 * is on the RAW bytes carried, and the line stays well under typical proxy
 * line limits this way). */
export const TUNNEL_DOWN_CHUNK_BYTES = 48 * 1024

/** Largest upstream send chunk (the wire body of one `send`). */
export const TUNNEL_UP_CHUNK_BYTES = 64 * 1024

/** Concurrent tunnels per device. */
export const MAX_TUNNELS_PER_DEVICE = 8

/** One RFC 6455 frame split off a byte stream. */
export interface Rfc6455Frame {
  opcode: number
  fin: boolean
  /** The payload with the client mask removed (both directions parse; the
   * mask belongs to client frames only and is undone here either way). */
  payload: Buffer
  /** The frame's complete wire bytes, mask included — the verbatim form a
   * validated frame is forwarded in. */
  raw: Buffer
}

/** The frame-size cap the gate parses (per frame, declared length): a
 * browser watch frame is a few KiB at most, and an unbounded declared
 * length would let a broken sender grow the parse buffer forever. */
export const MAX_GATE_FRAME_BYTES = 1024 * 1024

/** Split the COMPLETE frames at the front of `buffer` — client frames
 * (masked) and server frames (unmasked) alike. A partial frame at the tail
 * stays unconsumed for the next chunk; `violated` reports a frame whose
 * DECLARED length exceeds {@link MAX_GATE_FRAME_BYTES} (the caller refuses,
 * never waits for bytes that must not arrive). */
export function parseRfc6455Frames(buffer: Buffer): { frames: Rfc6455Frame[]; consumed: number; violated: boolean } {
  const queue = new ChunkedByteQueue()
  queue.push(buffer)
  const { frames, violated } = parseSharedRfc6455FramesFromQueue(queue, {
    maxPayloadBytes: MAX_GATE_FRAME_BYTES,
    includeRaw: true,
    copyPayload: true,
  })
  return { frames, consumed: buffer.length - queue.length, violated }
}

/**
 * Streaming RFC 6455 frame parser backed by {@link ChunkedByteQueue}.
 * Peeks only the 2/4/10-byte frame header until a full frame is queued,
 * immediately reporting `violated: true` when a frame's declared payload
 * length exceeds {@link MAX_GATE_FRAME_BYTES}.
 */
export function parseRfc6455FramesFromQueue(queue: ChunkedByteQueue): { frames: Rfc6455Frame[]; violated: boolean } {
  return parseSharedRfc6455FramesFromQueue(queue, {
    maxPayloadBytes: MAX_GATE_FRAME_BYTES,
    includeRaw: true,
    copyPayload: false,
  })
}

export { encodeRfc6455Frame } from './rfc6455-frame-parser.js'

function frameShareVerdict(
  tunnel: Tunnel,
  frame: Rfc6455Frame,
  isAccessible: (sessionId: string) => boolean,
  evaluatePolicy: BridgePolicyEvaluator | undefined,
): { ok: true } | { ok: false; status: number; code: string } {
  if (!frame.fin || frame.opcode === 0x0) return { ok: false, status: 400, code: 'bad-request' }
  if (frame.opcode === 0x8 || frame.opcode === 0x9 || frame.opcode === 0xA) return { ok: true }
  if (frame.opcode !== 0x1 && frame.opcode !== 0x2) return { ok: false, status: 400, code: 'bad-request' }
  let parsed: unknown
  try {
    parsed = JSON.parse(frame.payload.toString('utf8'))
  } catch {
    return { ok: false, status: 400, code: 'bad-request' }
  }
  let hits
  try {
    hits = locateAdapterIds(asAdapterRoute(tunnel.route), tunnel.route.path, new URLSearchParams(), parsed)
  } catch {
    return { ok: false, status: 400, code: 'bad-query' }
  }
  for (const hit of hits) {
    if (!isAccessible(hit.value)) return { ok: false, status: 403, code: 'not-shared' }
  }
  if (evaluatePolicy !== undefined) {
    const distinctIds = [...new Set(hits.map((hit) => hit.value))]
    const baseCtx = {
      plugin: tunnel.declaration.plugin,
      version: tunnel.declaration.version,
      scope: tunnel.route.scope,
      method: 'GET',
      path: tunnel.route.path,
      device: tunnel.device,
      adapted: tunnel.declaration.adapterCompat === true,
      upgrade: true,
    }
    if (distinctIds.length > 0) {
      for (const sid of distinctIds) {
        const verdict = evaluateBridgePolicy(evaluatePolicy, { ...baseCtx, sessionId: sid })
        if (!verdict.allow) {
          return { ok: false, status: 403, code: verdict.reason }
        }
      }
    } else {
      const verdict = evaluateBridgePolicy(evaluatePolicy, baseCtx)
      if (!verdict.allow) {
        return { ok: false, status: 403, code: verdict.reason }
      }
    }
  }
  return { ok: true }
}

const TUNNEL_CLIENT_HEADERS = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions'] as const

function cleanHeaderValue(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || /[\r\n]/.test(value)) return undefined
  return value
}

interface Tunnel {
  device: string
  declaration: NormalizedDeclaration
  upstream: Socket
  res: ServerResponse
  expectedSeq: number
  heartbeat: ReturnType<typeof setInterval>
  route: NormalizedBridgeRoute
  upFrameBuffer: ChunkedByteQueue | undefined
}

export interface CreatePluginTunnelOptions {
  bridge: {
    registry: BridgeRegistry
    getConsent: (device?: string) => Record<string, boolean>
    loopback: PluginLoopback
    evaluatePolicy?: BridgePolicyEvaluator
  }
  /** The loopback web server bind, re-read per tunnel (same live discipline
   * as every target read in this plugin). */
  getTarget: () => { protocol: 'http:' | 'https:'; port: number }
  isAccessible: (sessionId: string) => boolean
  /** Heartbeat interval for the open stream (the ping lines). */
  heartbeatMs: number
  /** Per-apply in-memory loopback marker bypassing `installPluginRouteIntercept`
   * when both halves run on the same `webServer` (peer mode). */
  loopbackSecret?: string
}

export interface PluginTunnelRoutes {
  /** `POST relay/v1/plugin-tunnel/open`. */
  open(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** `POST relay/v1/plugin-tunnel/send`. */
  send(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** `POST relay/v1/plugin-tunnel/close`. */
  close(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** Live tunnel count (the settings diagnostics). */
  tunnelCount(): number
}

/** The tunnel table: id → the live entry. Every teardown path removes its
 * own entry exactly once. */
export function createPluginTunnel(options: CreatePluginTunnelOptions): PluginTunnelRoutes {
  const tunnels = new Map<string, Tunnel>()

  const teardown = (tunnel: Tunnel, id: string, reason: 'upstream-closed' | 'upstream-error' | 'client-closed' | null): void => {
    if (tunnels.get(id) !== tunnel) return
    tunnels.delete(id)
    clearInterval(tunnel.heartbeat)
    tunnel.upFrameBuffer?.clear()
    if (reason !== null && !tunnel.res.writableEnded && !tunnel.res.destroyed) {
      writeLine(tunnel.res, { type: 'end', reason })
    }
    try {
      tunnel.res.end()
    } catch {
    }
    try {
      tunnel.upstream.destroy()
    } catch {
    }
  }

  const writeLine = (res: ServerResponse, value: Record<string, unknown>): boolean => {
    if (res.destroyed || res.writableEnded) return false
    return res.write(Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'))
  }

  const deviceOf = (req: IncomingMessage): string => {
    const raw = req.headers['x-zen-remote-device']
    const value = Array.isArray(raw) ? raw[0] : raw
    return typeof value === 'string' ? value : ''
  }

  const coordOf = (req: IncomingMessage, name: string): string | undefined => {
    const raw = req.headers[name]
    const value = Array.isArray(raw) ? raw[0] : raw
    return typeof value === 'string' ? value : undefined
  }

  const admitUpstreamFrames = (tunnel: Tunnel, isAccessible: (sessionId: string) => boolean): { ok: true; bytes: Buffer } | { ok: false; status: number; code: string } => {
    const queue = tunnel.upFrameBuffer!
    const parsed = parseRfc6455FramesFromQueue(queue)
    if (parsed.violated) return { ok: false, status: 400, code: 'bad-request' }
    const verified: Buffer[] = []
    for (const frame of parsed.frames) {
      const verdict = frameShareVerdict(tunnel, frame, isAccessible, options.bridge.evaluatePolicy)
      if (!verdict.ok) return verdict
      verified.push(frame.raw)
    }
    return {
      ok: true,
      bytes: verified.length === 0 ? Buffer.alloc(0) : verified.length === 1 ? verified[0] : Buffer.concat(verified),
    }
  }

  return {
    tunnelCount() {
      return tunnels.size
    },

    async open(req, res) {
      const bridge = options.bridge
      let body: Record<string, unknown>
      try {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += (chunk as Buffer).length
          if (size > 1024 * 1024) {
            pluginBridgeError(res, 413, 'body-too-large')
            return
          }
          chunks.push(Buffer.from(chunk as Uint8Array))
        }
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        if (!isRecord(parsed)) {
          pluginBridgeError(res, 400, 'bad-request')
          return
        }
        body = parsed
      } catch {
        pluginBridgeError(res, 400, 'bad-request')
        return
      }
      const rawHeaders = isRecord(body.headers) ? body.headers : undefined
      for (const optional of ['sec-websocket-protocol', 'sec-websocket-extensions']) {
        if (rawHeaders?.[optional] !== undefined && cleanHeaderValue(rawHeaders[optional]) === undefined) {
          pluginBridgeError(res, 400, 'bad-request')
          return
        }
      }
      const wsKey = rawHeaders === undefined ? undefined : cleanHeaderValue(rawHeaders['sec-websocket-key'])
      const wsVersion = rawHeaders === undefined ? undefined : cleanHeaderValue(rawHeaders['sec-websocket-version'])
      if (wsKey === undefined || wsVersion === undefined) {
        pluginBridgeError(res, 400, 'bad-request')
        return
      }
      let head: Buffer = Buffer.alloc(0)
      if (body.head !== undefined) {
        if (typeof body.head !== 'string') {
          pluginBridgeError(res, 400, 'bad-request')
          return
        }
        head = Buffer.from(body.head, 'base64')
        if (head.length === 0 && body.head !== '') {
          pluginBridgeError(res, 400, 'bad-request')
          return
        }
      }

      const coords = {
        pluginName: coordOf(req, 'x-zr-plugin') ?? '',
        pluginVersion: coordOf(req, 'x-zr-plugin-version') ?? '',
        pluginDigest: coordOf(req, 'x-zr-plugin-digest') ?? '',
        ...pluginCompatFields({
          adapterCompat: coordOf(req, 'x-zr-plugin-adapter-compat') === '1',
          routeTableDigest: coordOf(req, 'x-zr-plugin-route-digest'),
          surfaceDigest: coordOf(req, 'x-zr-plugin-surface-digest'),
          backendDigest: coordOf(req, 'x-zr-plugin-backend-digest'),
        }),
        routePath: coordOf(req, 'x-zr-path') ?? '',
        rawQuery: coordOf(req, 'x-zr-query') ?? '',
        method: 'GET',
        upgrade: true,
      }
      if (
        coords.pluginName === '' || coords.pluginVersion === '' || coords.pluginDigest === '' ||
        coords.routePath === '' || !coords.routePath.startsWith('/')
      ) {
        pluginBridgeError(res, 400, 'bad-request')
        return
      }
      const device = deviceOf(req)
      const validation = await validatePluginCall(bridge, coords, options.isAccessible, undefined, device)
      if (!validation.ok) {
        pluginBridgeError(res, validation.status, validation.code)
        return
      }
      if (!routeUpgradesOf(validation.route)) {
        pluginBridgeError(res, 404, 'route-undeclared')
        return
      }
      if (([...tunnels.values()].filter((tunnel) => tunnel.device === device)).length >= MAX_TUNNELS_PER_DEVICE) {
        pluginBridgeError(res, 429, 'busy')
        return
      }

      let cookie: string
      try {
        cookie = await bridge.loopback.cookieHeader()
      } catch {
        pluginBridgeError(res, 502, 'loopback-auth')
        return
      }
      const target = options.getTarget()
      let upstream: Socket
      try {
        upstream =
          target.protocol === 'https:'
            ? tlsConnect({ host: '127.0.0.1', port: target.port, rejectUnauthorized: false, servername: '127.0.0.1' })
            : netConnect({ host: '127.0.0.1', port: target.port })
      } catch {
        pluginBridgeError(res, 502, 'internal')
        return
      }
      const id = (await import('node:crypto')).randomBytes(16).toString('hex')
      const gated = routeUpgradesOf(validation.route) && routeLocatorOf(validation.route).in === 'json-body'
      const tunnel: Tunnel = {
        device,
        declaration: validation.declaration,
        upstream,
        res,
        expectedSeq: 0,
        route: validation.route,
        upFrameBuffer: gated ? new ChunkedByteQueue() : undefined,
        heartbeat: setInterval(() => {
          writeLine(res, { type: 'ping' })
        }, options.heartbeatMs),
      }
      if (typeof tunnel.heartbeat.unref === 'function') tunnel.heartbeat.unref()
      tunnels.set(id, tunnel)

      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
      })
      res.write(Buffer.from(`${JSON.stringify({ type: 'open', tunnel: id })}\n`, 'utf8'))

      const openLocator = routeLocatorOf(validation.route)
      const excludedServerHeader =
        openLocator.in === 'server' && openLocator.from === 'header' ? openLocator.name : undefined
      const extraRequestLines: string[] = []
      for (const name of routeRequestHeadersOf(validation.route)) {
        if (excludedServerHeader !== undefined && name === excludedServerHeader) continue
        if (!isValidBridgeRequestHeaderName(name)) continue
        const value = sanitizeForwardedHeaderValue(coordOf(req, `x-zr-fwd-${name}`))
        if (value !== undefined) extraRequestLines.push(`${name}: ${value}`)
      }
      const query = validation.normalizedQuery
      const requestLines = [
        `GET ${coords.routePath}${query === '' ? '' : `?${query}`} HTTP/1.1`,
        `Host: 127.0.0.1:${target.port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        `Sec-WebSocket-Key: ${wsKey}`,
        `Sec-WebSocket-Version: ${wsVersion}`,
        ...(rawHeaders?.['sec-websocket-protocol'] !== undefined ? [`Sec-WebSocket-Protocol: ${cleanHeaderValue(rawHeaders['sec-websocket-protocol'])}`] : []),
        ...(rawHeaders?.['sec-websocket-extensions'] !== undefined ? [`Sec-WebSocket-Extensions: ${cleanHeaderValue(rawHeaders['sec-websocket-extensions'])}`] : []),
        ...extraRequestLines,
        ...(cookie !== '' ? [`Cookie: ${cookie}`] : []),
        ...(options.loopbackSecret !== undefined && options.loopbackSecret !== ''
          ? [`X-Zen-Remote-Loopback: ${options.loopbackSecret}`]
          : []),
        '\r\n',
      ]
      upstream.write(requestLines.join('\r\n'))
      if (tunnel.upFrameBuffer !== undefined && head.length > 0) {
        tunnel.upFrameBuffer.push(head)
        const admitted = admitUpstreamFrames(tunnel, options.isAccessible)
        if (!admitted.ok) {
          teardown(tunnel, id, 'client-closed')
          return
        }
        if (admitted.bytes.length > 0) upstream.write(admitted.bytes)
      } else if (head.length > 0) {
        upstream.write(head)
      }

      const downstreamQueue = new ChunkedByteQueue()
      let drainPending = false
      const pumpDownstream = (): void => {
        if (drainPending) return
        while (downstreamQueue.length > 0) {
          const chunk = downstreamQueue.shift(TUNNEL_DOWN_CHUNK_BYTES)
          if (!writeLine(res, { type: 'data', b64: chunk.toString('base64') })) {
            upstream.pause()
            drainPending = true
            res.once('drain', () => {
              drainPending = false
              upstream.resume()
              pumpDownstream()
            })
            return
          }
        }
      }
      upstream.on('data', (chunk: Buffer) => {
        downstreamQueue.push(chunk)
        pumpDownstream()
      })
      upstream.on('close', () => {
        while (downstreamQueue.length > 0 && !res.destroyed && !res.writableEnded) {
          const chunk = downstreamQueue.shift(TUNNEL_DOWN_CHUNK_BYTES)
          writeLine(res, { type: 'data', b64: chunk.toString('base64') })
        }
        downstreamQueue.clear()
        teardown(tunnel, id, 'upstream-closed')
      })
      upstream.on('error', () => {
        teardown(tunnel, id, 'upstream-error')
      })
      res.on('close', () => {
        teardown(tunnel, id, null)
      })
    },

    async send(req, res) {
      const tunnelId = coordOf(req, 'x-zr-tunnel') ?? ''
      const seqRaw = coordOf(req, 'x-zr-seq') ?? ''
      const tunnel = tunnels.get(tunnelId)
      const device = deviceOf(req)
      if (tunnel === undefined || tunnel.device !== device) {
        pluginBridgeError(res, 404, 'tunnel-unknown')
        req.resume()
        return
      }
      if (!/^\d+$/u.test(seqRaw)) {
        pluginBridgeError(res, 400, 'bad-request')
        req.resume()
        return
      }
      const seq = Number(seqRaw)
      if (seq !== tunnel.expectedSeq) {
        teardown(tunnel, tunnelId, 'client-closed')
        pluginBridgeError(res, 409, 'tunnel-out-of-order')
        req.resume()
        return
      }
      const declaredLength = Number(req.headers['content-length'])
      if (Number.isFinite(declaredLength) && declaredLength > TUNNEL_UP_CHUNK_BYTES) {
        pluginBridgeError(res, 413, 'body-too-large')
        req.resume()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      let over = false
      for await (const chunk of req) {
        size += (chunk as Buffer).length
        if (size > TUNNEL_UP_CHUNK_BYTES) {
          over = true
          break
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
      }
      if (over) {
        pluginBridgeError(res, 413, 'body-too-large')
        req.resume()
        return
      }
      tunnel.expectedSeq = seq + 1
      // PB-26b: a json-body upgrade tunnel parses its upstream bytes into
      // RFC 6455 frames FIRST — every text frame is located and share-
      // checked before a byte of it reaches the plugin; a refused frame
      // answers the send's own HTTP status and tears the tunnel down. An
      // opaque (query-locator) tunnel skips the gate entirely.
      let outbound: Buffer
      if (tunnel.upFrameBuffer !== undefined) {
        for (const chunk of chunks) tunnel.upFrameBuffer.push(chunk)
        const admitted = admitUpstreamFrames(tunnel, options.isAccessible)
        if (!admitted.ok) {
          teardown(tunnel, tunnelId, 'client-closed')
          pluginBridgeError(res, admitted.status, admitted.code)
          return
        }
        outbound = admitted.bytes
      } else {
        outbound = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
      }
      if (outbound.length > 0) {
        const flushed = tunnel.upstream.write(outbound)
        if (!flushed) {
          await new Promise<void>((resolve) => {
            const settled = (): void => {
              tunnel.upstream.off('drain', settled)
              tunnel.upstream.off('close', settled)
              tunnel.upstream.off('error', settled)
              resolve()
            }
            tunnel.upstream.once('drain', settled)
            tunnel.upstream.once('close', settled)
            tunnel.upstream.once('error', settled)
          })
        }
      }
      if (tunnels.get(tunnelId) !== tunnel) {
        pluginBridgeError(res, 404, 'tunnel-unknown')
        return
      }
      responseJson(res, 200, { ok: true })
    },

    async close(req, res) {
      const tunnelId = coordOf(req, 'x-zr-tunnel') ?? ''
      const tunnel = tunnels.get(tunnelId)
      const device = deviceOf(req)
      if (tunnel !== undefined && tunnel.device !== device) {
        pluginBridgeError(res, 404, 'tunnel-unknown')
        return
      }
      if (tunnel !== undefined) {
        teardown(tunnel, tunnelId, 'client-closed')
      }
      responseJson(res, 200, { ok: true })
    },
  }
}
