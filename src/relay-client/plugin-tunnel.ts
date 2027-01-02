import { isValidBridgeRequestHeaderName, sanitizeForwardedHeaderValue } from '../plugin-bridge.js'
import type { RelayPluginRequest } from '../relay-client.js'
import { NdjsonLineAccumulator } from './stream-parser.js'
import {
  INVOKE_TIMEOUT_CAP_MS,
  MAX_STREAM_LINE_BYTES,
  RelayError,
  abortedError,
  messageOf,
  sizeBackedTimeoutMs,
} from './transport.js'
import type { RelayCredentials, RelayTransport } from './transport.js'

const PLUGIN_PATH = '/_dsh/zen-remote/relay/v1/plugin'
const PLUGIN_TUNNEL_OPEN_PATH = '/_dsh/zen-remote/relay/v1/plugin-tunnel/open'
const PLUGIN_TUNNEL_SEND_PATH = '/_dsh/zen-remote/relay/v1/plugin-tunnel/send'
const PLUGIN_TUNNEL_CLOSE_PATH = '/_dsh/zen-remote/relay/v1/plugin-tunnel/close'

interface RelayPluginTunnelOpenRequest extends RelayPluginRequest {
  wsHeaders: {
    'sec-websocket-key': string
    'sec-websocket-version': string
    'sec-websocket-protocol'?: string
    'sec-websocket-extensions'?: string
  }
  head?: string
}

export function pluginCompatHeaders(request: RelayPluginRequest): Record<string, string> {
  return {
    ...(request.adapterCompat === true ? { 'x-zr-plugin-adapter-compat': '1' } : {}),
    ...(request.routeTableDigest !== undefined ? { 'x-zr-plugin-route-digest': request.routeTableDigest } : {}),
    ...(request.surfaceDigest !== undefined ? { 'x-zr-plugin-surface-digest': request.surfaceDigest } : {}),
    ...(request.backendDigest !== undefined ? { 'x-zr-plugin-backend-digest': request.backendDigest } : {}),
  }
}

/**
 * Shared authentication and plugin-routing headers for both HTTP plugin
 * forwarding and WebSocket tunnel open requests.
 */
export function buildPluginHeaders(
  token: string,
  request: RelayPluginRequest,
  extra: {
    accept: string
    contentType?: string
    range?: string
    includeMethod?: boolean
  },
): Record<string, string> {
  const forwardedHeaders: Record<string, string> = {}
  if (request.requestHeaders !== undefined) {
    for (const [rawName, rawValue] of Object.entries(request.requestHeaders)) {
      const name = rawName.toLowerCase()
      if (!isValidBridgeRequestHeaderName(name)) continue
      const cleanValue = sanitizeForwardedHeaderValue(rawValue)
      if (cleanValue === undefined) continue
      forwardedHeaders[`x-zr-fwd-${name}`] = cleanValue
    }
  }
  return {
    authorization: `Bearer ${token}`,
    accept: extra.accept,
    ...(extra.range !== undefined ? { range: extra.range } : {}),
    ...(extra.contentType !== undefined ? { 'content-type': extra.contentType } : {}),
    'x-zr-plugin': request.plugin,
    'x-zr-plugin-version': request.version,
    'x-zr-plugin-digest': request.digest,
    ...pluginCompatHeaders(request),
    'x-zr-path': request.path,
    'x-zr-query': request.query,
    ...(extra.includeMethod === true ? { 'x-zr-method': request.method ?? 'GET' } : {}),
    ...forwardedHeaders,
  }
}

export function createRelayPluginTunnel(deps: {
  transport: Pick<
    RelayTransport,
    'requestTimeoutMs' | 'peerRecoveryMarginMs' | 'openManagedFetch' | 'exchangeRequest' | 'fetchDirect'
  >
  requireCredentials: () => RelayCredentials
  maxStreamLineBytes?: number
}) {
  const { transport, requireCredentials } = deps
  const { requestTimeoutMs, peerRecoveryMarginMs } = transport
  const maxStreamLineBytes = deps.maxStreamLineBytes ?? MAX_STREAM_LINE_BYTES

  async function pluginRequest(request: RelayPluginRequest, signal?: AbortSignal): Promise<Response> {
    const creds = requireCredentials()
    const hasBody = request.body !== undefined && request.body !== null
    const explicitHeaderTimeoutMs =
      typeof request.headerTimeoutMs === 'number' && Number.isFinite(request.headerTimeoutMs) && request.headerTimeoutMs > 0
        ? Math.min(request.headerTimeoutMs, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
        : undefined
    const headerTimeoutMs = explicitHeaderTimeoutMs !== undefined
      ? explicitHeaderTimeoutMs + peerRecoveryMarginMs
      : hasBody
        ? sizeBackedTimeoutMs(requestTimeoutMs, request.contentLength) + peerRecoveryMarginMs
        : requestTimeoutMs + peerRecoveryMarginMs

    const init: RequestInit = {
      method: 'POST',
      headers: buildPluginHeaders(creds.token, request, {
        accept: request.accept ?? 'application/json',
        range: request.range,
        contentType: hasBody ? request.contentType : undefined,
        includeMethod: true,
      }),
      ...(hasBody ? { body: request.body } : {}),
      redirect: 'manual',
    }
    if (hasBody) {
      ;(init as { duplex?: string }).duplex = 'half'
    }

    const { response, scope } = await transport.openManagedFetch(`${creds.url}${PLUGIN_PATH}`, init, {
      timeoutMs: headerTimeoutMs,
      signal,
      onceAbortListener: true,
      timeoutSetsOffline: false,
      timeoutCode: 'request-timeout',
    })
    // Header wait is complete: clear only the header deadline while keeping
    // the once-bound caller abort listener active for the streaming body.
    scope.clearTimers()
    return response
  }

  async function pluginTunnelOpen(
    request: RelayPluginTunnelOpenRequest,
    signal?: AbortSignal,
  ): Promise<{ tunnel: string; frames: AsyncIterable<Uint8Array> }> {
    const creds = requireCredentials()
    if (signal?.aborted) throw abortedError()
    const payload = {
      headers: request.wsHeaders,
      ...(request.head !== undefined && request.head !== '' ? { head: request.head } : {}),
    }
    const explicitHeaderTimeoutMs =
      typeof request.headerTimeoutMs === 'number' && Number.isFinite(request.headerTimeoutMs) && request.headerTimeoutMs > 0
        ? Math.min(request.headerTimeoutMs, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
        : undefined
    const headerTimeoutMs = (explicitHeaderTimeoutMs ?? requestTimeoutMs) + peerRecoveryMarginMs
    const { response, scope } = await transport.openManagedFetch(
      `${creds.url}${PLUGIN_TUNNEL_OPEN_PATH}`,
      {
        method: 'POST',
        headers: buildPluginHeaders(creds.token, request, {
          accept: 'application/x-ndjson',
          contentType: 'application/json',
        }),
        body: JSON.stringify(payload),
        redirect: 'manual',
      },
      {
        timeoutMs: headerTimeoutMs,
        signal,
        timeoutSetsOffline: false,
        timeoutCode: 'request-timeout',
      },
    )
    scope.clearTimers()

    if (response.status < 200 || response.status >= 300 || response.body === null) {
      scope.cleanup()
      const code = response.headers.get('x-zen-remote-error') ?? `http-${response.status}`
      const bodyText = await response.text().catch(() => '')
      throw new RelayError(code, bodyText === '' ? code : bodyText, response.status)
    }

    let tunnelId: string | undefined
    let upstreamClosed = false
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    const accumulator = new NdjsonLineAccumulator(
      maxStreamLineBytes,
      (limit) => new RelayError('line-too-large', `relay stream line exceeded ${limit} bytes`),
    )
    let chunkIter: Generator<Uint8Array> | undefined
    let eofReached = false

    const cleanupSignal = (): void => {
      scope.cleanup()
    }

    const nextLine = async (): Promise<string | null> => {
      while (true) {
        if (chunkIter !== undefined) {
          const step = chunkIter.next()
          if (!step.done) return decoder.decode(step.value)
          chunkIter = undefined
        }
        if (eofReached) return null
        const { done, value } = await reader.read()
        if (done) {
          eofReached = true
          const tailBytes = accumulator.flushTail()
          if (tailBytes === undefined || tailBytes.byteLength === 0) return null
          return decoder.decode(tailBytes)
        }
        if (value === undefined || value.byteLength === 0) continue
        chunkIter = accumulator.pushChunk(value)
      }
    }

    let first: string | null
    try {
      first = await nextLine()
    } catch (error: unknown) {
      cleanupSignal()
      try { void reader.cancel().catch(() => {}) } catch {}
      if (signal?.aborted) throw abortedError()
      if (error instanceof RelayError) throw error
      throw new RelayError('offline', messageOf(error))
    }

    if (first !== null) {
      try {
        const parsed: unknown = JSON.parse(first)
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          (parsed as { type?: unknown }).type === 'open' &&
          typeof (parsed as { tunnel?: unknown }).tunnel === 'string'
        ) {
          tunnelId = (parsed as { tunnel: string }).tunnel
        }
      } catch {
      }
    }

    if (tunnelId === undefined) {
      cleanupSignal()
      try { void reader.cancel().catch(() => {}) } catch {}
      const code = response.headers.get('x-zen-remote-error') ?? 'internal'
      throw new RelayError(code, 'the tunnel open stream never named a tunnel', response.status)
    }

    const frames: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            if (upstreamClosed) return { done: true, value: undefined }
            try {
              while (true) {
                const line = await nextLine()
                if (line === null) {
                  upstreamClosed = true
                  cleanupSignal()
                  return { done: true, value: undefined }
                }
                let parsed: unknown
                try {
                  parsed = JSON.parse(line)
                } catch {
                  continue
                }
                if (parsed === null || typeof parsed !== 'object') continue
                const frame = parsed as { type?: unknown; b64?: unknown; reason?: unknown }
                if (frame.type === 'data' && typeof frame.b64 === 'string' && frame.b64 !== '') {
                  return { done: false, value: new Uint8Array(Buffer.from(frame.b64, 'base64')) }
                }
                if (frame.type === 'end') {
                  upstreamClosed = true
                  cleanupSignal()
                  if (typeof frame.reason === 'string' && frame.reason === 'upstream-error') {
                    try { void reader.cancel().catch(() => {}) } catch {}
                    throw new RelayError('internal', 'the upstream tunnel socket failed')
                  }
                  return { done: true, value: undefined }
                }
              }
            } catch (err) {
              upstreamClosed = true
              cleanupSignal()
              try { void reader.cancel().catch(() => {}) } catch {}
              throw err
            }
          },
          async return(): Promise<IteratorResult<Uint8Array>> {
            upstreamClosed = true
            cleanupSignal()
            try { await reader.cancel() } catch {}
            return { done: true, value: undefined }
          },
        }
      },
    }

    return { tunnel: tunnelId, frames }
  }

  async function pluginTunnelSend(tunnel: string, seq: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const creds = requireCredentials()
    await transport.exchangeRequest(
      `${creds.url}${PLUGIN_TUNNEL_SEND_PATH}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${creds.token}`,
          accept: 'application/json',
          'content-type': 'application/octet-stream',
          'x-zr-tunnel': tunnel,
          'x-zr-seq': String(seq),
        },
        body: new Uint8Array(bytes) as unknown as BodyInit,
        redirect: 'manual',
      },
      signal,
      true,
      {
        timeoutMs: sizeBackedTimeoutMs(requestTimeoutMs, bytes.byteLength) + peerRecoveryMarginMs,
        timeoutSetsOffline: false,
      },
    )
  }

  async function pluginTunnelClose(tunnel: string, signal?: AbortSignal): Promise<void> {
    const creds = requireCredentials()
    await transport.fetchDirect(
      `${creds.url}${PLUGIN_TUNNEL_CLOSE_PATH}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${creds.token}`,
          accept: 'application/json',
          'x-zr-tunnel': tunnel,
        },
        redirect: 'manual',
      },
      signal,
    )
  }

  return {
    pluginRequest,
    pluginTunnelOpen,
    pluginTunnelSend,
    pluginTunnelClose,
  }
}
