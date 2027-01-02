import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable, Transform } from 'node:stream'
import {
  ADAPTER_RESPONSE_HEADER_ALLOWLIST,
  AdapterMultiValueQueryError,
  adapterOwnsRegistryEntry,
  adapterTailShapeViolation,
  locateAdapterIds,
  matchAdapterRoute,
  type AdapterVerdict,
  type NormalizedAdapter,
  type NormalizedAdapterRoute,
} from '../plugin-adapter-core.js'
import {
  BRIDGE_SAFE_RESPONSE_HEADERS,
  evaluateBridgePolicy,
  isValidBridgeRequestHeaderName,
  matchPluginIdentity,
  pluginCompatFields,
  routeLocatorOf,
  routeMaxBodyOf,
  routeMethodsOf,
  routeRequestHeadersOf,
  routeResponseHeadersOf,
  sanitizeForwardedHeaderValue,
  type PluginIdentityDescriptor,
} from '../plugin-bridge.js'
import { isLoopbackAuthError } from '../plugin-loopback.js'
import { validatePluginCall } from '../plugin-tunnel.js'
import {
  drainUpload,
  headerValue,
  type RelayPluginBridge,
  type RelaySubHandler,
} from './http-helpers.js'

const MAX_PLUGIN_REQUESTS_PER_DEVICE = 8
const PLUGIN_STREAM_CHUNK_BYTES = 65_536
const SAFE_RESPONSE_HEADER_SET: ReadonlySet<string> = new Set(BRIDGE_SAFE_RESPONSE_HEADERS)

function pickResponseHeaders(
  extraHeaders: Record<string, string> | undefined,
  allowlist: readonly string[],
): Record<string, string> {
  if (extraHeaders === undefined || allowlist.length === 0) return {}
  const picked: Record<string, string> = {}
  for (const name of allowlist) {
    if (!SAFE_RESPONSE_HEADER_SET.has(name)) continue
    const value = extraHeaders[name]
    if (typeof value === 'string' && value !== '') picked[name] = value
  }
  return picked
}

function extractForwardedRequestHeaders(
  req: IncomingMessage,
  declaredNames: readonly string[],
  excludeHeader?: string,
): Record<string, string> | undefined {
  if (declaredNames.length === 0) return undefined
  let extraHeaders: Record<string, string> | undefined
  for (const name of declaredNames) {
    if (excludeHeader !== undefined && name === excludeHeader) continue
    if (!isValidBridgeRequestHeaderName(name)) continue
    const value = sanitizeForwardedHeaderValue(headerValue(req, `x-zr-fwd-${name}`))
    if (value !== undefined) {
      if (extraHeaders === undefined) extraHeaders = {}
      extraHeaders[name] = value
    }
  }
  return extraHeaders
}

function relayPluginError(
  sendJson: (res: ServerResponse, status: number, body: unknown) => void,
  res: ServerResponse,
  status: number,
  code: string,
): void {
  res.setHeader('x-zen-remote-error', code)
  sendJson(res, status, { ok: false, error: { code } })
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
      if (upstreamEnded) {
        finish()
      } else if (!settled) {
        upstream.resume()
      }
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

    const onError = (err: Error): void => {
      finish(err)
    }

    res.once('close', onResClose)
    upstream.on('data', onData)
    upstream.on('end', onEnd)
    upstream.on('error', onError)
  })

  await new Promise<void>((resolve) => {
    if (res.writableEnded || res.destroyed) {
      resolve()
      return
    }
    const hardCapMs =
      endDrainTimeoutMs >= 1000 ? Math.max(endDrainTimeoutMs * 12, 120_000) : endDrainTimeoutMs * 12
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

export interface PluginRoutesHandlerOptions {
  readonly prefix: string
  readonly pluginBridge?: RelayPluginBridge
  readonly isAccessible: (sessionId: string) => boolean
  readonly endDrainTimeoutMs: number
  readonly drainDeadlineMs: number
  readonly drainSlackBytes: number
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
}

export function createPluginRoutesHandler(options: PluginRoutesHandlerOptions): RelaySubHandler {
  const {
    prefix,
    pluginBridge,
    isAccessible,
    endDrainTimeoutMs,
    drainDeadlineMs,
    drainSlackBytes,
    sendJson,
  } = options

  const pluginsByDevice = new Map<string, number>()

  function acquirePluginSlot(device: string): (() => void) | null {
    if ((pluginsByDevice.get(device) ?? 0) >= MAX_PLUGIN_REQUESTS_PER_DEVICE) return null
    pluginsByDevice.set(device, (pluginsByDevice.get(device) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (pluginsByDevice.get(device) ?? 1) - 1
      if (remaining <= 0) pluginsByDevice.delete(device)
      else pluginsByDevice.set(device, remaining)
    }
  }

  async function handleAdapterPluginRequest(
    req: IncomingMessage,
    res: ServerResponse,
    bridge: RelayPluginBridge,
    adapter: NormalizedAdapter,
    adapterRoute: NormalizedAdapterRoute,
    pluginMethod: string,
    bodylessMethod: boolean,
    pluginName: string,
    clientIdentity: PluginIdentityDescriptor,
    routePath: string,
    rawQuery: string,
  ): Promise<void> {
    if (pluginName !== adapter.plugin || !matchPluginIdentity(adapter.declaration, clientIdentity).ok) {
      relayPluginError(sendJson, res, 409, 'plugin-mismatch')
      return
    }
    if (adapterTailShapeViolation(adapterRoute, routePath)) {
      relayPluginError(sendJson, res, 400, 'bad-request')
      return
    }
    const adapterDevice = headerValue(req, 'x-zen-remote-device') ?? ''
    let adapterConsent: Record<string, boolean> = {}
    try {
      adapterConsent = bridge.getConsent(adapterDevice)
    } catch {
      adapterConsent = {}
    }
    if (adapterConsent[adapter.plugin] !== true) {
      relayPluginError(sendJson, res, 403, 'consent-off')
      return
    }
    if (!adapterRoute.methods.includes(pluginMethod)) {
      relayPluginError(sendJson, res, 405, 'method-undeclared')
      return
    }
    const releaseSlot = acquirePluginSlot(adapterDevice)
    if (releaseSlot === null) {
      relayPluginError(sendJson, res, 429, 'busy')
      return
    }
    let adapterGone = false
    let multiValueRefusal = false
    let adapterQueryOverride: string | undefined
    const adapterHangUp = new AbortController()
    const onAdapterGone = (): void => {
      adapterGone = true
      if (!res.writableEnded) adapterHangUp.abort()
    }
    res.on('close', onAdapterGone)
    res.on('error', onAdapterGone)
    try {
      const adapterSearch = new URLSearchParams(rawQuery)
      let stripServerQuery = false
      if (adapterRoute.locator.in === 'server' && adapterRoute.locator.from === 'query') {
        if (adapterSearch.has(adapterRoute.locator.name)) {
          adapterSearch.delete(adapterRoute.locator.name)
          stripServerQuery = true
        }
      }
      let parsedBody: unknown
      let bodyGiven = false
      let locatedIds: string[] = []
      if (adapterRoute.locator.in !== 'server') {
        if (!bodylessMethod && adapterRoute.locator.in === 'json-body') {
          const chunks: Buffer[] = []
          let size = 0
          let over = false
          for await (const chunk of req) {
            size += (chunk as Buffer).length
            if (size > adapterRoute.maxBody) {
              over = true
              break
            }
            chunks.push(Buffer.from(chunk as Uint8Array))
          }
          if (over) {
            relayPluginError(sendJson, res, 413, 'body-too-large')
            void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
            return
          }
          const bufferedBody = Buffer.concat(chunks)
          if (bufferedBody.length > 0) {
            try {
              parsedBody = JSON.parse(bufferedBody.toString('utf8'))
              bodyGiven = true
            } catch {
              relayPluginError(sendJson, res, 400, 'bad-request')
              return
            }
          }
        }
        const hits = (() => {
          try {
            return locateAdapterIds(adapterRoute, routePath, adapterSearch, bodyGiven ? parsedBody : undefined)
          } catch (error) {
            if (error instanceof AdapterMultiValueQueryError) {
              multiValueRefusal = true
              return []
            }
            throw error
          }
        })()
        if (multiValueRefusal) {
          relayPluginError(sendJson, res, 400, 'bad-query')
          return
        }
        if (hits.length === 0) {
          relayPluginError(sendJson, res, 400, 'bad-request')
          return
        }
        for (const hit of hits) {
          if (!isAccessible(hit.value)) {
            relayPluginError(sendJson, res, 403, 'not-shared')
            return
          }
        }
        locatedIds = hits.map((hit) => hit.value)
      }
      if (bridge.evaluatePolicy !== undefined) {
        const distinctIds = [...new Set(locatedIds)]
        const baseCtx = {
          plugin: adapter.plugin,
          version: adapter.declaration.version,
          scope: 'server' as const,
          method: pluginMethod,
          path: routePath,
          device: adapterDevice,
          adapted: true,
          upgrade: false,
        }
        if (distinctIds.length > 0) {
          for (const sid of distinctIds) {
            const policyVerdict = evaluateBridgePolicy(bridge.evaluatePolicy, { ...baseCtx, sessionId: sid })
            if (!policyVerdict.allow) {
              relayPluginError(sendJson, res, 403, policyVerdict.reason)
              return
            }
          }
        } else {
          const policyVerdict = evaluateBridgePolicy(bridge.evaluatePolicy, baseCtx)
          if (!policyVerdict.allow) {
            relayPluginError(sendJson, res, 403, policyVerdict.reason)
            return
          }
        }
      }
      let loopbackBody: Buffer | undefined
      if (bodyGiven) loopbackBody = Buffer.from(JSON.stringify(parsedBody), 'utf8')
      const serverHook = adapter.hooks.server?.request
      if (serverHook !== undefined) {
        let verdict: AdapterVerdict
        try {
          verdict = serverHook({
            method: pluginMethod,
            pathname: routePath,
            route: adapterRoute,
            query: adapterSearch,
            body: bodyGiven ? parsedBody : undefined,
          })
        } catch {
          relayPluginError(sendJson, res, 403, 'internal')
          return
        }
        if (!verdict.allow) {
          relayPluginError(sendJson, res, 403, verdict.reason)
          return
        }
        if (bodyGiven && verdict.body !== undefined) {
          loopbackBody = Buffer.from(JSON.stringify(verdict.body), 'utf8')
        }
        adapterQueryOverride = verdict.query !== undefined ? verdict.query.toString() : undefined
      }
      const adapterAccept = headerValue(req, 'accept')
      const adapterRange = headerValue(req, 'range')
      const adapterContentType = headerValue(req, 'content-type')
      let adapterBodyStream: Readable | null = null
      let adapterBodyGateError: Error | undefined
      if (!bodylessMethod && adapterRoute.locator.in === 'json-body') {
        adapterBodyStream = Readable.from(loopbackBody ?? Buffer.alloc(0))
      } else if (!bodylessMethod) {
        let pumped = 0
        const gate = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            pumped += chunk.length
            if (pumped > adapterRoute.maxBody) {
              callback(new Error('body-too-large'))
              return
            }
            callback(null, chunk)
          },
        })
        gate.on('error', (error) => {
          adapterBodyGateError = error
          adapterHangUp.abort()
        })
        req.pipe(gate)
        adapterBodyStream = gate
      }
      const outbound = await bridge.loopback.request(
        pluginMethod,
        routePath,
        adapterQueryOverride ?? (stripServerQuery ? adapterSearch.toString() : rawQuery),
        {
          ...(adapterAccept !== undefined ? { accept: adapterAccept } : {}),
          ...(adapterRange !== undefined ? { range: adapterRange } : {}),
          ...(adapterContentType !== undefined ? { contentType: adapterContentType } : {}),
        },
        adapterBodyStream,
        adapterHangUp.signal,
      )
      if (adapterBodyGateError !== undefined && !res.headersSent) {
        relayPluginError(sendJson, res, 413, 'body-too-large')
        void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        return
      }
      res.writeHead(outbound.status, {
        ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
        ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
        ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
        ...pickResponseHeaders(outbound.extraHeaders, ADAPTER_RESPONSE_HEADER_ALLOWLIST),
      })
      await streamPluginResponse(outbound.stream, res, () => adapterGone, endDrainTimeoutMs)
    } catch (error) {
      if (adapterHangUp.signal.aborted) {
        try {
          res.destroy()
        } catch {
        }
      } else if (isLoopbackAuthError(error)) {
        relayPluginError(sendJson, res, 502, 'loopback-auth')
      } else if (!res.headersSent) {
        relayPluginError(sendJson, res, 502, 'internal')
      } else {
        try {
          res.destroy()
        } catch {
        }
      }
    } finally {
      res.off('close', onAdapterGone)
      res.off('error', onAdapterGone)
      releaseSlot()
    }
  }

  async function handlePlugin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bridge = pluginBridge
    if (bridge === undefined) {
      sendJson(res, 501, { ok: false, error: { code: 'unsupported' } })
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
        relayPluginError(sendJson, res, 400, 'bad-request')
        await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        return
      }
    }
    const pluginName = headerValue(req, 'x-zr-plugin')
    const pluginVersion = headerValue(req, 'x-zr-plugin-version')
    const pluginDigest = headerValue(req, 'x-zr-plugin-digest')
    const compat = pluginCompatFields({
      adapterCompat: headerValue(req, 'x-zr-plugin-adapter-compat') === '1',
      routeTableDigest: headerValue(req, 'x-zr-plugin-route-digest'),
      surfaceDigest: headerValue(req, 'x-zr-plugin-surface-digest'),
      backendDigest: headerValue(req, 'x-zr-plugin-backend-digest'),
    })
    const routePath = headerValue(req, 'x-zr-path')
    const rawQuery = headerValue(req, 'x-zr-query') ?? ''
    if (
      pluginName === undefined ||
      pluginName === '' ||
      pluginVersion === undefined ||
      pluginVersion === '' ||
      pluginDigest === undefined ||
      pluginDigest === '' ||
      routePath === undefined ||
      !routePath.startsWith('/')
    ) {
      relayPluginError(sendJson, res, 400, 'bad-request')
      return
    }
    const clientIdentity: PluginIdentityDescriptor = {
      version: pluginVersion,
      digest: pluginDigest,
      ...compat,
    }
    const liveAdapters = bridge.getAdapters ? bridge.getAdapters() : bridge.adapters
    const adapterHit = matchAdapterRoute(liveAdapters, routePath)
    if (adapterHit !== undefined && adapterOwnsRegistryEntry(adapterHit.adapter, bridge.registry.get(adapterHit.adapter.plugin))) {
      await handleAdapterPluginRequest(
        req,
        res,
        bridge,
        adapterHit.adapter,
        adapterHit.route,
        pluginMethod,
        bodylessMethod,
        pluginName,
        clientIdentity,
        routePath,
        rawQuery,
      )
      return
    }
    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    const validation = await validatePluginCall(
      bridge,
      {
        pluginName,
        pluginVersion,
        pluginDigest,
        ...compat,
        routePath,
        rawQuery,
        method: pluginMethod,
        upgrade: false,
      },
      isAccessible,
      async (maxBody) => {
        const chunks: Buffer[] = []
        let size = 0
        try {
          for await (const chunk of req) {
            size += (chunk as Buffer).length
            if (size > maxBody) return { kind: 'over' as const }
            chunks.push(Buffer.from(chunk as Uint8Array))
          }
        } catch {
          return { kind: 'corrupt' as const }
        }
        const buffered = Buffer.concat(chunks)
        if (buffered.length === 0) return { kind: 'body' as const, buffered }
        try {
          return { kind: 'body' as const, buffered, parsed: JSON.parse(buffered.toString('utf8')) }
        } catch {
          return { kind: 'corrupt' as const }
        }
      },
      device,
    )
    if (!validation.ok) {
      relayPluginError(sendJson, res, validation.status, validation.code)
      if (validation.code === 'body-too-large') void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
      return
    }
    const route = validation.route
    if (!routeMethodsOf(route).includes(pluginMethod)) {
      relayPluginError(sendJson, res, 405, 'method-undeclared')
      return
    }
    const maxBody = routeMaxBodyOf(route)
    const declaredLength = Number(headerValue(req, 'content-length'))
    if (!bodylessMethod && validation.bufferedBody === undefined && Number.isFinite(declaredLength) && declaredLength > maxBody) {
      relayPluginError(sendJson, res, 413, 'body-too-large')
      await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
      return
    }
    const releaseSlot = acquirePluginSlot(device)
    if (releaseSlot === null) {
      relayPluginError(sendJson, res, 429, 'busy')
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
      const routeLocator = routeLocatorOf(route)
      const excludedServerHeader =
        routeLocator.in === 'server' && routeLocator.from === 'header' ? routeLocator.name : undefined
      const extraHeaders = extractForwardedRequestHeaders(req, routeRequestHeadersOf(route), excludedServerHeader)
      let bodyStream: IncomingMessage | Readable | null = null
      const bodyAbort = new AbortController()
      const bodySignal = AbortSignal.any([hangUp.signal, bodyAbort.signal])
      if (validation.bufferedBody !== undefined) {
        bodyStream = Readable.from(validation.bufferedBody)
      } else if (!bodylessMethod) {
        let pumped = 0
        const gate = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            pumped += chunk.length
            if (pumped > maxBody) {
              req.pause()
              callback(new Error('body-too-large'))
              return
            }
            callback(null, chunk)
          },
        })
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
        pluginMethod,
        routePath,
        validation.normalizedQuery,
        {
          ...(accept !== undefined ? { accept } : {}),
          ...(range !== undefined ? { range } : {}),
          ...(contentType !== undefined ? { contentType } : {}),
          ...(extraHeaders !== undefined ? { extraHeaders } : {}),
        },
        bodyStream,
        bodySignal,
      )
      res.writeHead(outbound.status, {
        ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
        ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
        ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
        ...pickResponseHeaders(outbound.extraHeaders, routeResponseHeadersOf(route)),
      })
      await streamPluginResponse(outbound.stream, res, () => clientGone, endDrainTimeoutMs)
    } catch (error) {
      if (!res.headersSent && bodyGateError !== undefined && bodyGateError.message === 'body-too-large') {
        relayPluginError(sendJson, res, 413, 'body-too-large')
        void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
      } else if (hangUp.signal.aborted) {
        try {
          res.destroy()
        } catch {
        }
      } else if (isLoopbackAuthError(error)) {
        relayPluginError(sendJson, res, 502, 'loopback-auth')
      } else if (!res.headersSent) {
        relayPluginError(sendJson, res, 502, 'internal')
      } else {
        try {
          res.destroy()
        } catch {
        }
      }
    } finally {
      res.off('close', onClientGone)
      res.off('error', onClientGone)
      releaseSlot()
    }
  }

  async function handlePluginTunnel(
    req: IncomingMessage,
    res: ServerResponse,
    action: 'open' | 'send' | 'close',
  ): Promise<void> {
    const tunnel = pluginBridge?.tunnel
    if (tunnel === undefined) {
      sendJson(res, 501, { ok: false, error: { code: 'unsupported' } })
      return
    }
    await tunnel[action](req, res)
  }

  return function handlePluginRoutes(req, res, pathname): Promise<void> | false {
    if (req.method !== 'POST') return false
    if (pathname === `${prefix}/v1/plugin`) return handlePlugin(req, res)
    if (pathname === `${prefix}/v1/plugin-tunnel/open`) return handlePluginTunnel(req, res, 'open')
    if (pathname === `${prefix}/v1/plugin-tunnel/send`) return handlePluginTunnel(req, res, 'send')
    if (pathname === `${prefix}/v1/plugin-tunnel/close`) return handlePluginTunnel(req, res, 'close')
    return false
  }
}
