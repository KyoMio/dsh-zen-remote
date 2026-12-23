import { Readable, Transform } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { decideHttpRoute } from '../relay-access.js'
import { routeMethodsOf, routeMaxBodyOf } from '../plugin-bridge.js'
import { validatePluginCall } from '../plugin-tunnel.js'
import { isLoopbackAuthError } from '../plugin-loopback.js'
import type { AdapterVerdict, NormalizedAdapter, NormalizedAdapterRoute } from '../plugin-adapter-core.js'
import {
  AdapterMultiValueQueryError,
  adapterOwnsRegistryEntry,
  adapterTailShapeViolation,
  locateAdapterIds,
  matchAdapterRoute,
} from '../plugin-adapter-core.js'
import {
  MAX_PLUGIN_REQUESTS_PER_DEVICE,
  acquireDeviceSlot,
  releaseDeviceSlot,
  type RelayPluginBridgeOptions,
  type RelayServerContext,
} from './context.js'
import {
  drainUpload,
  hangUpOf,
  headerValue,
  readBodyOrRespond,
  relayPluginError,
  responseJson,
} from './http-utils.js'
import type { RelayRequestContext, RelayRoute } from './router.js'

const PLUGIN_STREAM_CHUNK_BYTES = 65_536

function endPluginResponseWithWatchdog(res: ServerResponse, endDrainTimeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    if (res.writableEnded || res.destroyed) {
      resolve()
      return
    }
    const hardCapMs = endDrainTimeoutMs >= 1000 ? Math.max(endDrainTimeoutMs * 12, 120_000) : endDrainTimeoutMs * 12
    const deadlineAt = Date.now() + hardCapMs
    const socket = res.socket
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const destroyRes = (): void => {
      try {
        res.destroy()
      } catch {
      }
    }
    const armWatchdog = (): void => {
      if (watchdog !== undefined) clearTimeout(watchdog)
      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) {
        destroyRes()
        return
      }
      watchdog = setTimeout(destroyRes, Math.min(endDrainTimeoutMs, remaining))
      if (typeof watchdog.unref === 'function') watchdog.unref()
    }
    const onDrain = (): void => {
      if (!res.destroyed) armWatchdog()
    }
    const settled = (): void => {
      if (watchdog !== undefined) clearTimeout(watchdog)
      res.off('drain', onDrain)
      if (socket && socket !== (res as unknown)) socket.off('drain', onDrain)
      res.off('finish', settled)
      res.off('close', settled)
      resolve()
    }
    res.on('drain', onDrain)
    if (socket && socket !== (res as unknown)) socket.on('drain', onDrain)
    res.once('finish', settled)
    res.once('close', settled)
    armWatchdog()
    res.end()
  })
}

async function streamPluginResponse(
  upstream: Readable,
  res: ServerResponse,
  isClientGone: () => boolean,
  endDrainTimeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let writing = false
    let upstreamEnded = false
    let settled = false
    let cleanupWait: (() => void) | undefined

    const finish = (err?: Error): void => {
      if (settled) return
      settled = true
      cleanupWait?.()
      res.off('close', onResClose)
      upstream.off('data', onData)
      upstream.off('end', onEnd)
      upstream.off('error', onError)
      if (err !== undefined) reject(err)
      else resolve()
    }

    const onResClose = (): void => {
      upstream.destroy()
      finish()
    }

    const writeSliceLoop = (buf: Buffer, offset: number): void => {
      while (offset < buf.length) {
        if (settled || isClientGone() || res.destroyed || res.writableEnded) {
          upstream.destroy()
          finish()
          return
        }
        const end = Math.min(offset + PLUGIN_STREAM_CHUNK_BYTES, buf.length)
        const slice = offset === 0 && end === buf.length ? buf : buf.subarray(offset, end)
        offset = end
        if (!res.write(slice)) {
          upstream.pause()
          const onDrain = (): void => {
            cleanupWait?.()
            cleanupWait = undefined
            writeSliceLoop(buf, offset)
          }
          cleanupWait = () => res.off('drain', onDrain)
          res.once('drain', onDrain)
          return
        }
      }
      writing = false
      if (upstreamEnded) finish()
      else if (!settled) upstream.resume()
    }

    const onData = (chunk: Buffer): void => {
      if (settled || isClientGone() || res.destroyed || res.writableEnded) {
        upstream.destroy()
        finish()
        return
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buf.length > PLUGIN_STREAM_CHUNK_BYTES) {
        writing = true
        upstream.pause()
      }
      writeSliceLoop(buf, 0)
    }

    const onEnd = (): void => {
      upstreamEnded = true
      if (!writing) finish()
    }

    const onError = (err: Error): void => finish(err)

    res.once('close', onResClose)
    upstream.on('data', onData)
    upstream.on('end', onEnd)
    upstream.on('error', onError)
  })

  await endPluginResponseWithWatchdog(res, endDrainTimeoutMs)
}

export async function handleHttpProxy(request: RelayRequestContext): Promise<void> {
  const { req, res, ctx } = request
  const body = await readBodyOrRespond(req, res)
  if (body === undefined) return
  if (body.body !== undefined || typeof body.route !== 'string' || typeof body.query !== 'string') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  const decision = decideHttpRoute(body.route, body.query, ctx.isAccessible)
  if (!decision.allow) {
    const status = decision.reason === 'unknown-route' ? 404 : decision.reason === 'not-shared' ? 403 : 400
    responseJson(res, status, { ok: false, error: { code: decision.reason } })
    return
  }
  const dispatch = ctx.options.getApiFetch?.()
  if (dispatch === undefined) {
    responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
    return
  }
  let syntheticReq: Request
  try {
    syntheticReq = new Request(`http://relay.local/api/${body.route}?${decision.query}`, {
      method: 'GET',
      signal: hangUpOf(res),
    })
  } catch {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  try {
    const upstream = await dispatch(syntheticReq)
    const bodyText = await upstream.text()
    const contentType = upstream.headers.get('content-type') ?? undefined
    responseJson(res, 200, {
      ok: true,
      value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
    })
  } catch {
    responseJson(res, 502, { ok: false, error: { code: 'internal' } })
  }
}

interface PluginCallCoords {
  pluginMethod: string
  bodylessMethod: boolean
  pluginName: string
  pluginVersion: string
  pluginDigest: string
  routePath: string
  rawQuery: string
}

async function readBoundedJsonBody(
  req: IncomingMessage,
  maxBody: number,
): Promise<{ kind: 'over' } | { kind: 'corrupt' } | { kind: 'body'; buffered: Buffer; parsed?: unknown }> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > maxBody) return { kind: 'over' }
      chunks.push(Buffer.from(chunk as Uint8Array))
    }
  } catch {
    return { kind: 'corrupt' }
  }
  const buffered = Buffer.concat(chunks)
  if (buffered.length === 0) return { kind: 'body', buffered }
  try {
    return { kind: 'body', buffered, parsed: JSON.parse(buffered.toString('utf8')) }
  } catch {
    return { kind: 'corrupt' }
  }
}

function createBodyCapTransform(maxBody: number, pauseReqOnCap: boolean, req: IncomingMessage): Transform {
  let pumped = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pumped += chunk.length
      if (pumped > maxBody) {
        if (pauseReqOnCap) req.pause()
        callback(new Error('body-too-large'))
        return
      }
      callback(null, chunk)
    },
  })
}

function handlePluginLoopbackError(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RelayServerContext,
  hangUp: AbortController,
  error: unknown,
  bodyGateError?: Error,
): void {
  if (!res.headersSent && bodyGateError !== undefined && bodyGateError.message === 'body-too-large') {
    relayPluginError(res, 413, 'body-too-large')
    void drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    return
  }
  if (hangUp.signal.aborted || res.headersSent) {
    try {
      res.destroy()
    } catch {
    }
    return
  }
  relayPluginError(res, 502, isLoopbackAuthError(error) ? 'loopback-auth' : 'internal')
}

async function handleAdapterPluginCall(
  request: RelayRequestContext,
  bridge: RelayPluginBridgeOptions,
  coords: PluginCallCoords,
  adapter: NormalizedAdapter,
  adapterRoute: NormalizedAdapterRoute,
): Promise<void> {
  const { req, res, device, ctx } = request
  if (coords.pluginVersion !== adapter.declaration.version || coords.pluginDigest !== adapter.digest) {
    relayPluginError(res, 409, 'plugin-mismatch')
    return
  }
  if (adapterTailShapeViolation(adapterRoute, coords.routePath)) {
    relayPluginError(res, 400, 'bad-request')
    return
  }
  let adapterConsent: Record<string, boolean> = {}
  try {
    adapterConsent = bridge.getConsent(device)
  } catch {
    adapterConsent = {}
  }
  if (adapterConsent[adapter.plugin] !== true) {
    relayPluginError(res, 403, 'consent-off')
    return
  }
  if (!adapterRoute.methods.includes(coords.pluginMethod)) {
    relayPluginError(res, 405, 'method-undeclared')
    return
  }
  if (!acquireDeviceSlot(ctx.pluginsByDevice, device, MAX_PLUGIN_REQUESTS_PER_DEVICE)) {
    relayPluginError(res, 429, 'busy')
    return
  }
  let adapterGone = false
  const adapterHangUp = new AbortController()
  const onAdapterGone = (): void => {
    adapterGone = true
    if (!res.writableEnded) adapterHangUp.abort()
  }
  res.on('close', onAdapterGone)
  res.on('error', onAdapterGone)
  try {
    await executeAdapterLoopback(request, bridge, coords, adapter, adapterRoute, adapterHangUp, () => adapterGone)
  } catch (error) {
    handlePluginLoopbackError(req, res, ctx, adapterHangUp, error)
  } finally {
    res.off('close', onAdapterGone)
    res.off('error', onAdapterGone)
    releaseDeviceSlot(ctx.pluginsByDevice, device)
  }
}

async function executeAdapterLoopback(
  request: RelayRequestContext,
  bridge: RelayPluginBridgeOptions,
  coords: PluginCallCoords,
  adapter: NormalizedAdapter,
  adapterRoute: NormalizedAdapterRoute,
  adapterHangUp: AbortController,
  isGone: () => boolean,
): Promise<void> {
  const { req, res, ctx } = request
  const adapterSearch = new URLSearchParams(coords.rawQuery)
  let parsedBody: unknown
  let bodyGiven = false
  if (!coords.bodylessMethod && adapterRoute.locator.in === 'json-body') {
    const read = await readBoundedJsonBody(req, adapterRoute.maxBody)
    if (read.kind === 'over') {
      relayPluginError(res, 413, 'body-too-large')
      void drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
      return
    }
    if (read.kind === 'corrupt') {
      relayPluginError(res, 400, 'bad-request')
      return
    }
    if (read.buffered.length > 0) {
      parsedBody = read.parsed
      bodyGiven = true
    }
  }
  let hits
  try {
    hits = locateAdapterIds(adapterRoute, coords.routePath, adapterSearch, bodyGiven ? parsedBody : undefined)
  } catch (error) {
    if (error instanceof AdapterMultiValueQueryError) {
      relayPluginError(res, 400, 'bad-query')
      return
    }
    throw error
  }
  if (hits.length === 0) {
    relayPluginError(res, 400, 'bad-request')
    return
  }
  if (hits.some((hit) => !ctx.isAccessible(hit.value))) {
    relayPluginError(res, 403, 'not-shared')
    return
  }
  let loopbackBody = bodyGiven ? Buffer.from(JSON.stringify(parsedBody), 'utf8') : undefined
  let adapterQueryOverride: string | undefined
  const serverHook = adapter.hooks.server?.request
  if (serverHook !== undefined) {
    let verdict: AdapterVerdict
    try {
      verdict = serverHook({
        method: coords.pluginMethod,
        pathname: coords.routePath,
        route: adapterRoute,
        query: adapterSearch,
        body: bodyGiven ? parsedBody : undefined,
      })
    } catch {
      relayPluginError(res, 403, 'internal')
      return
    }
    if (!verdict.allow) {
      relayPluginError(res, 403, verdict.reason)
      return
    }
    if (bodyGiven && verdict.body !== undefined) {
      loopbackBody = Buffer.from(JSON.stringify(verdict.body), 'utf8')
    }
    adapterQueryOverride = verdict.query !== undefined ? verdict.query.toString() : undefined
  }
  const accept = headerValue(req, 'accept')
  const range = headerValue(req, 'range')
  const contentType = headerValue(req, 'content-type')
  let bodyStream: Readable | null = null
  let bodyGateError: Error | undefined
  if (!coords.bodylessMethod && adapterRoute.locator.in === 'json-body') {
    bodyStream = Readable.from(loopbackBody ?? Buffer.alloc(0))
  } else if (!coords.bodylessMethod) {
    const gate = createBodyCapTransform(adapterRoute.maxBody, false, req)
    gate.on('error', (error) => {
      bodyGateError = error
      adapterHangUp.abort()
    })
    req.pipe(gate)
    bodyStream = gate
  }
  const outbound = await bridge.loopback.request(
    coords.pluginMethod,
    coords.routePath,
    adapterQueryOverride ?? coords.rawQuery,
    {
      ...(accept !== undefined ? { accept } : {}),
      ...(range !== undefined ? { range } : {}),
      ...(contentType !== undefined ? { contentType } : {}),
    },
    bodyStream,
    adapterHangUp.signal,
  )
  if (bodyGateError !== undefined && !res.headersSent) {
    relayPluginError(res, 413, 'body-too-large')
    void drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    return
  }
  res.writeHead(outbound.status, {
    ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
    ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
    ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
    ...outbound.extraHeaders,
  })
  await streamPluginResponse(outbound.stream, res, isGone, ctx.endDrainTimeoutMs)
}

async function handleCooperativePluginCall(
  request: RelayRequestContext,
  bridge: RelayPluginBridgeOptions,
  coords: PluginCallCoords,
): Promise<void> {
  const { req, res, device, ctx } = request
  const validation = await validatePluginCall(
    bridge,
    {
      pluginName: coords.pluginName,
      pluginVersion: coords.pluginVersion,
      pluginDigest: coords.pluginDigest,
      routePath: coords.routePath,
      rawQuery: coords.rawQuery,
    },
    ctx.isAccessible,
    (maxBody) => readBoundedJsonBody(req, maxBody),
    device,
  )
  if (!validation.ok) {
    relayPluginError(res, validation.status, validation.code)
    if (validation.code === 'body-too-large') void drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    return
  }
  const route = validation.route
  if (!routeMethodsOf(route).includes(coords.pluginMethod)) {
    relayPluginError(res, 405, 'method-undeclared')
    return
  }
  const maxBody = routeMaxBodyOf(route)
  const declaredLength = Number(headerValue(req, 'content-length'))
  if (!coords.bodylessMethod && validation.bufferedBody === undefined && Number.isFinite(declaredLength) && declaredLength > maxBody) {
    relayPluginError(res, 413, 'body-too-large')
    await drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    return
  }
  if (!acquireDeviceSlot(ctx.pluginsByDevice, device, MAX_PLUGIN_REQUESTS_PER_DEVICE)) {
    relayPluginError(res, 429, 'busy')
    return
  }
  let clientGone = false
  let bodyGateError: Error | undefined
  const hangUp = new AbortController()
  const onClientGone = (): void => {
    clientGone = true
    if (!res.writableEnded) hangUp.abort()
  }
  res.on('close', onClientGone)
  res.on('error', onClientGone)
  try {
    const accept = headerValue(req, 'accept')
    const range = headerValue(req, 'range')
    const contentType = headerValue(req, 'content-type')
    let bodyStream: IncomingMessage | Readable | null = null
    const bodyAbort = new AbortController()
    const bodySignal = AbortSignal.any([hangUp.signal, bodyAbort.signal])
    if (validation.bufferedBody !== undefined) {
      bodyStream = Readable.from(validation.bufferedBody)
    } else if (!coords.bodylessMethod) {
      const gate = createBodyCapTransform(maxBody, true, req)
      gate.on('error', (error) => {
        if (bodyGateError === undefined) bodyGateError = error
        bodyAbort.abort()
      })
      req.on('error', (error) => {
        if (bodyGateError === undefined) bodyGateError = error
        gate.destroy(error)
      })
      gate.on('close', () => {
        if (!res.writableEnded) req.pause()
      })
      bodyStream = gate
      req.pipe(gate)
    }
    const outbound = await bridge.loopback.request(
      coords.pluginMethod,
      coords.routePath,
      validation.normalizedQuery,
      {
        ...(accept !== undefined ? { accept } : {}),
        ...(range !== undefined ? { range } : {}),
        ...(contentType !== undefined ? { contentType } : {}),
      },
      bodyStream,
      bodySignal,
    )
    res.writeHead(outbound.status, {
      ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
      ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
      ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
    })
    await streamPluginResponse(outbound.stream, res, () => clientGone, ctx.endDrainTimeoutMs)
  } catch (error) {
    handlePluginLoopbackError(req, res, ctx, hangUp, error, bodyGateError)
  } finally {
    res.off('close', onClientGone)
    res.off('error', onClientGone)
    releaseDeviceSlot(ctx.pluginsByDevice, device)
  }
}

export async function handlePluginProxy(request: RelayRequestContext): Promise<void> {
  const { req, res, ctx } = request
  const bridge = ctx.options.pluginBridge
  if (bridge === undefined) {
    responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
    return
  }
  const pluginMethod = headerValue(req, 'x-zr-method') ?? 'GET'
  const bodylessMethod = pluginMethod === 'GET' || pluginMethod === 'HEAD'
  if (bodylessMethod) {
    let bodyBytes = 0
    for await (const chunk of req) {
      bodyBytes += (chunk as Buffer).length
      break
    }
    if (bodyBytes > 0) {
      relayPluginError(res, 400, 'bad-request')
      await drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
      return
    }
  }
  const pluginName = headerValue(req, 'x-zr-plugin')
  const pluginVersion = headerValue(req, 'x-zr-plugin-version')
  const pluginDigest = headerValue(req, 'x-zr-plugin-digest')
  const routePath = headerValue(req, 'x-zr-path')
  const rawQuery = headerValue(req, 'x-zr-query') ?? ''
  if (
    pluginName === undefined || pluginName === '' ||
    pluginVersion === undefined || pluginVersion === '' ||
    pluginDigest === undefined || pluginDigest === '' ||
    routePath === undefined || !routePath.startsWith('/')
  ) {
    relayPluginError(res, 400, 'bad-request')
    return
  }
  const coords: PluginCallCoords = {
    pluginMethod,
    bodylessMethod,
    pluginName,
    pluginVersion,
    pluginDigest,
    routePath,
    rawQuery,
  }
  const adapterHit = matchAdapterRoute(bridge.adapters, routePath)
  if (adapterHit !== undefined && adapterOwnsRegistryEntry(adapterHit.adapter, bridge.registry.get(adapterHit.adapter.plugin))) {
    await handleAdapterPluginCall(request, bridge, coords, adapterHit.adapter, adapterHit.route)
    return
  }
  await handleCooperativePluginCall(request, bridge, coords)
}

function createTunnelDelegate(action: 'open' | 'send' | 'close') {
  return async (request: RelayRequestContext): Promise<void> => {
    const tunnel = request.ctx.options.pluginBridge?.tunnel
    if (tunnel === undefined) {
      responseJson(request.res, 501, { ok: false, error: { code: 'unsupported' } })
      return
    }
    await tunnel[action](request.req, request.res)
  }
}

export function createHttpPluginRoutes(): readonly RelayRoute[] {
  return [
    { method: 'POST', path: '/v1/http', handler: handleHttpProxy },
    { method: 'POST', path: '/v1/plugin', handler: handlePluginProxy },
    { method: 'POST', path: '/v1/plugin-tunnel/open', handler: createTunnelDelegate('open') },
    { method: 'POST', path: '/v1/plugin-tunnel/send', handler: createTunnelDelegate('send') },
    { method: 'POST', path: '/v1/plugin-tunnel/close', handler: createTunnelDelegate('close') },
  ]
}
