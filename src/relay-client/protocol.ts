import {
  BINARY_ENVELOPE_REQUEST_HEADER,
  INVOKE_BINARY_RESULT_METHODS,
} from '../invoke-binary.js'
import { IF_VERSION_HEADER, canonicalJson as previewCanonicalJson } from '../preview-cache.js'
import { isPlainObject as isRecord } from '../plain-object.js'
import {
  DEVICE_NAME_PATH,
  EVENT_RESULT_PATH,
  HANDSHAKE_PATH,
  HTTP_PATH,
  INVOKE_PATH,
  INVOKE_TIMEOUT_CAP_MS,
  PING_PATH,
  PLUGIN_PATH,
  PLUGIN_TUNNEL_CLOSE_PATH,
  PLUGIN_TUNNEL_OPEN_PATH,
  PLUGIN_TUNNEL_SEND_PATH,
  RelayError,
  SESSION_SNAPSHOT_PATH,
  UNSHARE_PATH,
  UPLOAD_PATH,
  abortedError,
  invokeTimeoutMs,
  messageOf,
  relayCredentialsDigest,
  sizeBackedTimeoutMs,
  uploadBudgetMs,
  type FetchSessionSnapshotResult,
  type RelayCredentials,
  type RelayHttpResult,
  type RelayPluginRequest,
  type RelayUploadOptions,
  type SessionSnapshotRequest,
} from './types.js'
import type { RelayTransportStateMachine, TransportStateMachineHooks } from './transport-state-machine.js'
import { readPayload, requestInit, uploadInit, type ExchangeTransport } from './wire.js'

export interface RelayProtocolClient {
  readonly transportHooks: TransportStateMachineHooks
  probeHealth(): Promise<boolean>
  invoke(namespace: string, method: string, args: unknown, signal?: AbortSignal): Promise<unknown>
  fetchSessionSnapshot(request: SessionSnapshotRequest, signal?: AbortSignal): Promise<FetchSessionSnapshotResult>
  postEventResult(eventId: string, result: unknown, signal?: AbortSignal): Promise<unknown>
  unshare(sessionId: string, signal?: AbortSignal): Promise<void>
  http(route: string, query: string, signal?: AbortSignal): Promise<RelayHttpResult>
  upload(options: RelayUploadOptions, signal?: AbortSignal): Promise<RelayHttpResult>
  pluginRequest(request: RelayPluginRequest, signal?: AbortSignal): Promise<Response>
  pluginTunnelOpen(
    request: RelayPluginRequest & {
      wsHeaders: { 'sec-websocket-key': string; 'sec-websocket-version': string; 'sec-websocket-protocol'?: string; 'sec-websocket-extensions'?: string }
      head?: string
    },
    signal?: AbortSignal,
  ): Promise<{ tunnel: string; frames: AsyncIterable<Uint8Array> }>
  pluginTunnelSend(tunnel: string, seq: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void>
  pluginTunnelClose(tunnel: string, signal?: AbortSignal): Promise<void>
}

function parseSnapshotValue(value: unknown): FetchSessionSnapshotResult {
  if (!isRecord(value)) {
    throw new RelayError('bad-response', 'session-snapshot answer carries no value')
  }
  if ((value.mode === 'full' || value.mode === undefined) && 'snapshot' in value) {
    return { ok: true, mode: 'full', snapshot: value.snapshot }
  }
  if (value.mode === 'unchanged' && typeof value.cursor === 'number') {
    return {
      ok: true,
      mode: 'unchanged',
      cursor: value.cursor,
      ...(value.header !== undefined ? { header: value.header } : {}),
      hasMore: Boolean(value.hasMore),
      ...(value.projections !== undefined ? { projections: value.projections } : {}),
      ...(value.assistantStream !== undefined ? { assistantStream: value.assistantStream } : {}),
    }
  }
  if (
    value.mode === 'delta' &&
    typeof value.baseCursor === 'number' &&
    typeof value.cursor === 'number' &&
    Array.isArray(value.records)
  ) {
    return {
      ok: true,
      mode: 'delta',
      baseCursor: value.baseCursor,
      cursor: value.cursor,
      ...(value.header !== undefined ? { header: value.header } : {}),
      records: value.records,
      hasMore: Boolean(value.hasMore),
      ...(value.projections !== undefined ? { projections: value.projections } : {}),
      ...(value.assistantStream !== undefined ? { assistantStream: value.assistantStream } : {}),
    }
  }
  throw new RelayError('bad-response', 'session-snapshot answer has unexpected shape')
}

function parseHttpResultValue(value: unknown, errorMessage: string): RelayHttpResult {
  if (!isRecord(value) || typeof value.status !== 'number' || !Number.isSafeInteger(value.status) || typeof value.body !== 'string') {
    throw new RelayError('internal', errorMessage)
  }
  return {
    status: value.status,
    contentType: typeof value.contentType === 'string' ? value.contentType : undefined,
    body: value.body,
  }
}

function createTunnelFramesIterable(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  nextLine: () => Promise<string | null>,
  cleanupSignal: () => void,
): AsyncIterable<Uint8Array> {
  let upstreamClosed = false
  return {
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
              const frame = parsed as { type?: unknown; b64?: unknown }
              if (frame.type === 'data' && typeof frame.b64 === 'string' && frame.b64 !== '') {
                return { done: false, value: new Uint8Array(Buffer.from(frame.b64, 'base64')) }
              }
              if (frame.type === 'end') {
                upstreamClosed = true
                cleanupSignal()
                return { done: true, value: undefined }
              }
            }
          } catch (err) {
            upstreamClosed = true
            cleanupSignal()
            throw err
          }
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          upstreamClosed = true
          cleanupSignal()
          try {
            await reader.cancel()
          } catch {
          }
          return { done: true, value: undefined }
        },
      }
    },
  }
}

export function createRelayProtocolClient(params: {
  fetchImpl: typeof fetch
  requestTimeoutMs: number
  peerRecoveryMarginMs: number
  stateMachine: RelayTransportStateMachine
  transport: ExchangeTransport
}): RelayProtocolClient {
  const { fetchImpl, requestTimeoutMs, peerRecoveryMarginMs, stateMachine, transport } = params

  const transportHooks: TransportStateMachineHooks = {
    performHandshake(creds: RelayCredentials): Promise<Record<string, unknown>> {
      return transport.exchange(HANDSHAKE_PATH, '{}', undefined, false, creds, {
        timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
      })
    },
    async performPushDeviceName(creds: RelayCredentials, name: string): Promise<unknown> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        const response = await fetchImpl(`${creds.url}${DEVICE_NAME_PATH}`, {
          ...requestInit(creds.token, JSON.stringify({ name })),
          signal: controller.signal,
        })
        return response.ok ? await readPayload(response) : undefined
      } finally {
        clearTimeout(timer)
      }
    },
    async performRefreshHandshake(creds: RelayCredentials): Promise<unknown> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        const response = await fetchImpl(`${creds.url}${HANDSHAKE_PATH}`, {
          ...requestInit(creds.token, '{}'),
          signal: controller.signal,
        })
        if (!response.ok) return undefined
        return await readPayload(response)
      } finally {
        clearTimeout(timer)
      }
    },
  }

  async function probeHealth(): Promise<boolean> {
    if (stateMachine.healthProbeInFlight !== undefined) return stateMachine.healthProbeInFlight
    const epoch = stateMachine.healthProbeEpoch
    const pending = (async (): Promise<boolean> => {
      let creds: RelayCredentials
      try {
        creds = stateMachine.requireCredentials()
      } catch {
        return false
      }
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), Math.min(requestTimeoutMs, 8_000))
      if (typeof timer.unref === 'function') timer.unref()
      try {
        const response = await fetchImpl(`${creds.url}${PING_PATH}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${creds.token}`, accept: 'application/json' },
          redirect: 'manual',
          signal: ac.signal,
        })
        return stateMachine.healthProbeEpoch === epoch && response.ok
      } catch {
        return false
      } finally {
        clearTimeout(timer)
      }
    })()
    stateMachine.healthProbeInFlight = pending
    try {
      return await pending
    } finally {
      if (stateMachine.healthProbeInFlight === pending) stateMachine.healthProbeInFlight = undefined
    }
  }

  async function invoke(namespace: string, method: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    const creds = stateMachine.requireCredentials()
    const bodyJson = JSON.stringify({ namespace, method, args })
    const timeoutMs = invokeTimeoutMs(requestTimeoutMs, bodyJson, peerRecoveryMarginMs)
    const isBinaryMethod = INVOKE_BINARY_RESULT_METHODS.has(`${namespace}/${method}`)
    if (!isBinaryMethod) {
      const payload = await transport.exchange(INVOKE_PATH, bodyJson, signal, true, creds, {
        timeoutMs,
        timeoutSetsOffline: false,
        acceptGzip: true,
      })
      return payload.value
    }

    const requestDigest = relayCredentialsDigest(creds.url, creds.token)
    const cacheKey = `${namespace}/${method}:${previewCanonicalJson(args)}`
    const cached = stateMachine.previewCache.get(cacheKey)
    const extraHeaders: Record<string, string> = {
      [BINARY_ENVELOPE_REQUEST_HEADER]: '1',
      ...(cached !== undefined ? { [IF_VERSION_HEADER]: cached.version } : {}),
    }
    let payload = await transport.exchange(INVOKE_PATH, bodyJson, signal, true, creds, {
      timeoutMs,
      timeoutSetsOffline: false,
      acceptGzip: true,
      extraHeaders,
    })
    if (payload.notModified === true) {
      if (cached !== undefined) return cached.value
      payload = await transport.exchange(INVOKE_PATH, bodyJson, signal, true, creds, {
        timeoutMs,
        timeoutSetsOffline: false,
        acceptGzip: true,
        extraHeaders: { [BINARY_ENVELOPE_REQUEST_HEADER]: '1' },
      })
    }
    if (
      !stateMachine.stopped &&
      stateMachine.credentialsDigest === requestDigest &&
      isRecord(payload.value) &&
      typeof payload.value.version === 'string' &&
      payload.value.version !== ''
    ) {
      stateMachine.previewCache.set(cacheKey, payload.value.version, payload.value)
    }
    return payload.value
  }

  async function fetchSessionSnapshot(
    request: SessionSnapshotRequest,
    signal?: AbortSignal,
  ): Promise<FetchSessionSnapshotResult> {
    const creds = stateMachine.requireCredentials()
    if (stateMachine.snapshotUnsupported) return { ok: false, reason: 'unsupported' }
    try {
      const payload = await transport.exchange(SESSION_SNAPSHOT_PATH, JSON.stringify(request), signal, true, creds, {
        acceptGzip: true,
        timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
        timeoutSetsOffline: false,
        transportSetsOffline: false,
      })
      return parseSnapshotValue(payload.value)
    } catch (error) {
      if (error instanceof RelayError && error.status === 404) {
        stateMachine.snapshotUnsupported = true
        return { ok: false, reason: 'unsupported' }
      }
      throw error
    }
  }

  async function postEventResult(eventId: string, result: unknown, signal?: AbortSignal): Promise<unknown> {
    const creds = stateMachine.requireCredentials()
    const payload = await transport.exchange(EVENT_RESULT_PATH, JSON.stringify({ eventId, result }), signal, true, creds, {
      timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
    })
    return payload.value
  }

  async function unshare(sessionId: string, signal?: AbortSignal): Promise<void> {
    const creds = stateMachine.requireCredentials()
    await transport.exchange(UNSHARE_PATH, JSON.stringify({ sessionId }), signal, true, creds, {
      timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
    })
  }

  async function http(route: string, query: string, signal?: AbortSignal): Promise<RelayHttpResult> {
    const creds = stateMachine.requireCredentials()
    const payload = await transport.exchange(HTTP_PATH, JSON.stringify({ route, query }), signal, true, creds, {
      timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
    })
    return parseHttpResultValue(payload.value, 'the relay http answer carries no upstream response')
  }

  async function upload(options: RelayUploadOptions, signal?: AbortSignal): Promise<RelayHttpResult> {
    const creds = stateMachine.requireCredentials()
    const paramsObj = new URLSearchParams()
    paramsObj.set('sessionId', options.sessionId)
    if (options.name !== undefined) paramsObj.set('name', options.name)
    if (options.mediaType !== undefined) paramsObj.set('mediaType', options.mediaType)
    const body =
      options.body ??
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.close()
        },
      })
    const payload = await transport.exchangeRequest(
      `${creds.url}${UPLOAD_PATH}?${paramsObj.toString()}`,
      uploadInit(creds.token, body),
      signal,
      true,
      {
        timeoutMs: uploadBudgetMs(requestTimeoutMs, options.bytes, peerRecoveryMarginMs),
        timeoutSetsOffline: false,
        transportSetsOffline: false,
      },
    )
    return parseHttpResultValue(payload.value, 'the relay upload answer carries no upstream response')
  }

  async function pluginRequest(request: RelayPluginRequest, signal?: AbortSignal): Promise<Response> {
    const creds = stateMachine.requireCredentials()
    const controller = new AbortController()
    const onExternalAbort = (): void => controller.abort()
    if (signal !== undefined) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const hasBody = request.body !== undefined && request.body !== null
    const explicitHeaderTimeoutMs =
      typeof request.headerTimeoutMs === 'number' && Number.isFinite(request.headerTimeoutMs) && request.headerTimeoutMs > 0
        ? Math.min(request.headerTimeoutMs, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
        : undefined
    const headerTimeoutMs =
      explicitHeaderTimeoutMs !== undefined
        ? explicitHeaderTimeoutMs + peerRecoveryMarginMs
        : hasBody
          ? sizeBackedTimeoutMs(requestTimeoutMs, request.contentLength) + peerRecoveryMarginMs
          : requestTimeoutMs + peerRecoveryMarginMs
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, headerTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: {
          authorization: `Bearer ${creds.token}`,
          accept: request.accept ?? 'application/json',
          ...(request.range !== undefined ? { range: request.range } : {}),
          ...(hasBody && request.contentType !== undefined ? { 'content-type': request.contentType } : {}),
          'x-zr-plugin': request.plugin,
          'x-zr-plugin-version': request.version,
          'x-zr-plugin-digest': request.digest,
          'x-zr-path': request.path,
          'x-zr-query': request.query,
          'x-zr-method': request.method ?? 'GET',
        },
        ...(hasBody ? { body: request.body } : {}),
        redirect: 'manual',
        signal: controller.signal,
      }
      if (hasBody) (init as { duplex?: string }).duplex = 'half'
      try {
        return await fetchImpl(`${creds.url}${PLUGIN_PATH}`, init)
      } catch (error) {
        if (signal?.aborted) throw abortedError()
        if (timedOut) {
          stateMachine.noteFailure('request-timeout')
          throw new RelayError('request-timeout', `no response within ${headerTimeoutMs} ms`)
        }
        stateMachine.noteFailure('offline')
        stateMachine.setState('offline')
        throw new RelayError('offline', messageOf(error))
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async function pluginTunnelOpen(
    request: RelayPluginRequest & {
      wsHeaders: { 'sec-websocket-key': string; 'sec-websocket-version': string; 'sec-websocket-protocol'?: string; 'sec-websocket-extensions'?: string }
      head?: string
    },
    signal?: AbortSignal,
  ): Promise<{ tunnel: string; frames: AsyncIterable<Uint8Array> }> {
    const creds = stateMachine.requireCredentials()
    if (signal?.aborted) throw abortedError()
    const payload = {
      headers: request.wsHeaders,
      ...(request.head !== undefined && request.head !== '' ? { head: request.head } : {}),
    }
    const controller = new AbortController()
    const onExternalAbort = (): void => controller.abort()
    if (signal !== undefined) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onExternalAbort)
    }
    const headerTimeoutMs = requestTimeoutMs + peerRecoveryMarginMs
    let headersTimedOut = false
    const headerTimer = setTimeout(() => {
      headersTimedOut = true
      controller.abort()
    }, headerTimeoutMs)
    if (typeof headerTimer.unref === 'function') headerTimer.unref()

    let response: Response
    try {
      response = await fetchImpl(`${creds.url}${PLUGIN_TUNNEL_OPEN_PATH}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${creds.token}`,
          accept: 'application/x-ndjson',
          'content-type': 'application/json',
          'x-zr-plugin': request.plugin,
          'x-zr-plugin-version': request.version,
          'x-zr-plugin-digest': request.digest,
          'x-zr-path': request.path,
          'x-zr-query': request.query,
        },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: controller.signal,
      })
    } catch (error: unknown) {
      clearTimeout(headerTimer)
      signal?.removeEventListener('abort', onExternalAbort)
      if (signal?.aborted) throw abortedError()
      if (headersTimedOut) {
        stateMachine.noteFailure('request-timeout')
        throw new RelayError('request-timeout', `no response within ${headerTimeoutMs} ms`)
      }
      stateMachine.noteFailure('offline')
      stateMachine.setState('offline')
      throw new RelayError('offline', messageOf(error))
    }
    clearTimeout(headerTimer)

    if (response.status < 200 || response.status >= 300 || response.body === null) {
      signal?.removeEventListener('abort', onExternalAbort)
      const code = response.headers.get('x-zen-remote-error') ?? `http-${response.status}`
      const bodyText = await response.text().catch(() => '')
      throw new RelayError(code, bodyText === '' ? code : bodyText, response.status)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let lineBuffer = ''
    const cleanupSignal = (): void => {
      signal?.removeEventListener('abort', onExternalAbort)
    }
    const nextLine = async (): Promise<string | null> => {
      while (true) {
        const idx = lineBuffer.indexOf('\n')
        if (idx >= 0) {
          const line = lineBuffer.slice(0, idx)
          lineBuffer = lineBuffer.slice(idx + 1)
          return line
        }
        const { done, value } = await reader.read()
        if (done) {
          const tail = lineBuffer
          lineBuffer = ''
          return tail === '' ? null : tail
        }
        lineBuffer += decoder.decode(value, { stream: true })
      }
    }

    let first: string | null
    try {
      first = await nextLine()
    } catch (error: unknown) {
      cleanupSignal()
      try {
        void reader.cancel().catch(() => {})
      } catch {
      }
      if (signal?.aborted) throw abortedError()
      throw new RelayError('offline', messageOf(error))
    }

    let tunnelId: string | undefined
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
      try {
        void reader.cancel().catch(() => {})
      } catch {
      }
      const code = response.headers.get('x-zen-remote-error') ?? 'internal'
      throw new RelayError(code, 'the tunnel open stream never named a tunnel', response.status)
    }

    return {
      tunnel: tunnelId,
      frames: createTunnelFramesIterable(reader, nextLine, cleanupSignal),
    }
  }

  async function pluginTunnelSend(tunnel: string, seq: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const creds = stateMachine.requireCredentials()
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
      { timeoutMs: sizeBackedTimeoutMs(requestTimeoutMs, bytes.byteLength) + peerRecoveryMarginMs, timeoutSetsOffline: false },
    )
  }

  async function pluginTunnelClose(tunnel: string, signal?: AbortSignal): Promise<void> {
    const creds = stateMachine.requireCredentials()
    if (signal?.aborted) throw abortedError()
    await fetchImpl(`${creds.url}${PLUGIN_TUNNEL_CLOSE_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${creds.token}`,
        accept: 'application/json',
        'x-zr-tunnel': tunnel,
      },
      redirect: 'manual',
      signal,
    }).catch((error: unknown) => {
      if (signal?.aborted) throw abortedError()
      throw new RelayError('offline', messageOf(error))
    })
  }

  return {
    transportHooks,
    probeHealth,
    invoke,
    fetchSessionSnapshot,
    postEventResult,
    unshare,
    http,
    upload,
    pluginRequest,
    pluginTunnelOpen,
    pluginTunnelSend,
    pluginTunnelClose,
  }
}
