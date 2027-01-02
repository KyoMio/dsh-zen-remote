import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import {
  BINARY_ENVELOPE_ENCODING,
  BINARY_ENVELOPE_REQUEST_HEADER,
  INVOKE_BINARY_RESULT_METHODS,
  MAX_BINARY_ENVELOPE_BYTES,
  decodeBinaryEnvelope,
} from '../invoke-binary.js'
import { isPlainObject as isRecord } from '../plain-object.js'
import { IF_VERSION_HEADER, PreviewCache, canonicalJson } from '../preview-cache.js'

const INVOKE_PATH = '/_dsh/zen-remote/relay/v1/invoke'
const SESSION_SNAPSHOT_PATH = '/_dsh/zen-remote/relay/v1/session-snapshot'
const UNSHARE_PATH = '/_dsh/zen-remote/relay/v1/unshare'
const EVENT_RESULT_PATH = '/_dsh/zen-remote/relay/v1/event-result'
const HTTP_PATH = '/_dsh/zen-remote/relay/v1/http'
const UPLOAD_PATH = '/_dsh/zen-remote/relay/v1/upload'

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const INVOKE_TIMEOUT_PER_MIB_MS = 10_000
export const INVOKE_TIMEOUT_CAP_MS = 900_000
export const MAX_STREAM_LINE_BYTES = 64 * 1024 * 1024
export const MAX_GUNZIP_BYTES = 64 * 1024 * 1024

/**
 * Path-recovery margin added for peer-virtual mounts: covers direct UDP loss
 * detection plus WS relay fallback handshake so a single mid-flight path switch
 * fits inside the same round trip.
 */
export const PEER_UPLOAD_RECOVERY_MARGIN_MS = 20_000

const gunzipAsync = promisify(gunzip)

export type RelayState = 'unpaired' | 'connecting' | 'online' | 'offline' | 'revoked' | 'incompatible'

export interface RelayCredentials {
  url: string
  token: string
}

export interface RelayJsonResult {
  status: number
  body: Record<string, unknown>
}

export interface RelayUploadOptions {
  sessionId: string
  name?: string
  mediaType?: string
  body: ReadableStream<Uint8Array> | null
  bytes?: number
}

export interface RelayHttpResult {
  status: number
  contentType: string | undefined
  body: string
}

export interface SessionSnapshotRequest {
  address: unknown
  maxMessages?: number
  turnWindow?: unknown
  assistantStream?: boolean
  knownCursor?: number
}

export type FetchSessionSnapshotResult =
  | { ok: true; mode: 'full'; snapshot: unknown }
  | {
      ok: true
      mode: 'unchanged'
      cursor: number
      header?: unknown
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }
  | {
      ok: true
      mode: 'delta'
      baseCursor: number
      cursor: number
      header?: unknown
      records: unknown[]
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }
  | { ok: false; reason: 'unsupported' }

/**
 * One relay failure. Fields are assigned in the constructor body rather than
 * declared as parameter properties so Node's strip-only type mode accepts it.
 */
export class RelayError extends Error {
  code: string
  status?: number
  reason?: string
  details?: Record<string, unknown>

  constructor(code: string, message?: string, httpStatus?: number, reason?: string, details?: Record<string, unknown>) {
    super(message === undefined ? code : message)
    this.name = 'RelayError'
    this.code = code
    if (httpStatus !== undefined) this.status = httpStatus
    if (reason !== undefined) this.reason = reason
    if (details !== undefined) this.details = details
  }
}

/**
 * Credential digest recorded beside a completed handshake: sha256 over
 * `url + "\n" + token`, first 16 hex chars.
 */
export function relayCredentialsDigest(serverUrl: string, token: string): string {
  return createHash('sha256').update(`${serverUrl}\n${token}`).digest('hex').slice(0, 16)
}

export function sizeBackedTimeoutMs(requestTimeoutMs: number, bytes: number | undefined): number {
  const mib = bytes === undefined ? Number.POSITIVE_INFINITY : Math.floor(bytes / (1024 * 1024))
  return Math.min(requestTimeoutMs + INVOKE_TIMEOUT_PER_MIB_MS * mib, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
}

export function invokeTimeoutMs(requestTimeoutMs: number, bodyJson: string, recoveryMarginMs = 0): number {
  const base = sizeBackedTimeoutMs(requestTimeoutMs, Buffer.byteLength(bodyJson, 'utf8'))
  if (recoveryMarginMs <= 0) return base
  return Math.min(base + recoveryMarginMs, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
}

export function uploadBudgetMs(requestTimeoutMs: number, bytes: number | undefined, recoveryMarginMs = 0): number {
  const base = sizeBackedTimeoutMs(requestTimeoutMs, bytes)
  if (bytes === undefined || recoveryMarginMs <= 0) return base
  return Math.min(base + recoveryMarginMs, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function abortedError(): RelayError {
  return new RelayError('aborted', 'the caller aborted the request')
}

export function infoString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function detailsOf(error: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = error.details
  if (!isRecord(raw)) return undefined
  const code = typeof error.code === 'string' ? error.code : undefined
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value
    else if (
      code === 'workspace/session-delete-failed' &&
      key === 'remainingSessionIds' &&
      Array.isArray(value) &&
      value.every((item): item is string => typeof item === 'string' && item !== '')
    ) {
      out[key] = [...value]
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Shared JSON POST request init. Only endpoint headers live here because DSH's
 * undici dispatcher rejects hand-set content-length headers.
 */
export function requestInit(
  token: string,
  bodyJson: string,
  acceptGzip = false,
  extraHeaders?: Record<string, string>,
): RequestInit {
  return {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      ...(acceptGzip ? { 'x-zr-accept-encoding': 'gzip' } : {}),
      ...(extraHeaders ?? {}),
    },
    body: bodyJson,
    redirect: 'manual',
  }
}

/**
 * Shared binary upload POST request init with chunked streaming body.
 */
export function uploadInit(token: string, body: ReadableStream<Uint8Array>): RequestInit {
  const init: RequestInit = {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      accept: 'application/json',
    },
    body,
    redirect: 'manual',
  }
  ;(init as { duplex?: string }).duplex = 'half'
  return init
}

/**
 * Parse one response body leniently. Body read failures reject (transport error);
 * non-JSON bodies become `undefined` so the HTTP status classifier handles them.
 */
export async function readPayload(
  response: Response,
  onProgress?: () => void,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  const zrEncoding = response.headers.get('x-zr-content-encoding')?.trim().toLowerCase()
  const readWithAbort = async <T>(startWork: () => Promise<T>, onAbortCancel?: () => void): Promise<T> => {
    if (abortSignal?.aborted) {
      onAbortCancel?.()
      throw new Error('aborted')
    }
    const work = startWork()
    if (abortSignal === undefined) return work
    // Prevent unhandled rejection if abort wins the race and `work` rejects later.
    work.catch(() => {})
    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            onAbortCancel?.()
            reject(new Error('aborted'))
          }
          abortSignal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
    } finally {
      if (onAbort !== undefined) abortSignal.removeEventListener('abort', onAbort)
    }
  }
  const readBodyBytes = async (maxBytes?: number): Promise<Buffer | undefined> => {
    if (response.body === null || response.body === undefined || typeof response.body.getReader !== 'function') {
      return undefined
    }
    if (abortSignal?.aborted) throw new Error('aborted')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    let cancelled = false
    const cancelReader = (): void => {
      if (cancelled) return
      cancelled = true
      void reader.cancel().catch(() => {})
    }
    try {
      await readWithAbort(async () => {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value !== undefined && value.byteLength > 0) {
            totalBytes += value.byteLength
            if (maxBytes !== undefined && totalBytes > maxBytes) {
              cancelReader()
              throw new RelayError('bad-response', `binary envelope exceeded ${maxBytes} bytes`, response.status)
            }
            onProgress?.()
            chunks.push(value)
          }
        }
      }, cancelReader)
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks)
  }

  if (zrEncoding === BINARY_ENVELOPE_ENCODING) {
    const raw = (await readBodyBytes(MAX_BINARY_ENVELOPE_BYTES)) ?? Buffer.from(await readWithAbort(() => response.arrayBuffer()))
    if (raw.byteLength > MAX_BINARY_ENVELOPE_BYTES) {
      throw new RelayError('bad-response', `binary envelope exceeded ${MAX_BINARY_ENVELOPE_BYTES} bytes`, response.status)
    }
    if (raw.byteLength === 0) {
      if (response.status >= 200 && response.status < 300) {
        throw new RelayError('bad-response', 'empty binary envelope payload', response.status)
      }
      return undefined
    }
    try {
      return decodeBinaryEnvelope(raw)
    } catch (error) {
      if (response.status >= 200 && response.status < 300) {
        throw new RelayError('bad-response', `failed to decode binary envelope: ${messageOf(error)}`, response.status)
      }
      return undefined
    }
  }

  let text: string
  if (zrEncoding === 'gzip') {
    const raw = (abortSignal !== undefined || onProgress !== undefined)
      ? (await readBodyBytes()) ?? Buffer.from(await readWithAbort(() => response.arrayBuffer()))
      : Buffer.from(await response.arrayBuffer())
    if (raw.byteLength === 0) return undefined
    try {
      const plain = await gunzipAsync(raw, { maxOutputLength: MAX_GUNZIP_BYTES })
      text = plain.toString('utf8')
    } catch (error) {
      if (response.status >= 200 && response.status < 300) {
        throw new RelayError('bad-response', `failed to gunzip relay payload: ${messageOf(error)}`, response.status)
      }
      return undefined
    }
  } else if (abortSignal !== undefined || onProgress !== undefined) {
    const raw = await readBodyBytes()
    text = raw !== undefined ? raw.toString('utf8') : await readWithAbort(() => response.text())
  } else {
    text = await response.text()
  }
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export interface RequestAbortScope {
  readonly controller: AbortController
  readonly signal: AbortSignal
  readonly timedOut: boolean
  readonly activeTimeoutMs: number
  externalAborted(): boolean
  armTimeout(ms: number): void
  armHardTimeout(ms: number): void
  clearTimers(): void
  cleanup(): void
}

/**
 * Unified AbortController, external AbortSignal linkage, and unref'd timeout
 * timer management shared across all relay client request paths.
 */
export function createRequestAbortScope(
  externalSignal?: AbortSignal,
  options: { once?: boolean } = {},
): RequestAbortScope {
  const controller = new AbortController()
  const onExternalAbort = (): void => {
    controller.abort()
  }
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort()
    else if (options.once === true) externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    else externalSignal.addEventListener('abort', onExternalAbort)
  }

  let timedOut = false
  let activeTimeoutMs = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let hardTimer: ReturnType<typeof setTimeout> | undefined

  const clearTimers = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (hardTimer !== undefined) {
      clearTimeout(hardTimer)
      hardTimer = undefined
    }
  }

  const armTimeout = (ms: number): void => {
    if (timer !== undefined) clearTimeout(timer)
    activeTimeoutMs = ms
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
  }

  const armHardTimeout = (ms: number): void => {
    if (hardTimer !== undefined) clearTimeout(hardTimer)
    hardTimer = setTimeout(() => {
      timedOut = true
      activeTimeoutMs = ms
      controller.abort()
    }, ms)
    if (typeof hardTimer.unref === 'function') hardTimer.unref()
  }

  const cleanup = (): void => {
    clearTimers()
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }

  return {
    controller,
    signal: controller.signal,
    get timedOut(): boolean {
      return timedOut
    },
    get activeTimeoutMs(): number {
      return activeTimeoutMs
    },
    externalAborted: () => externalSignal?.aborted === true,
    armTimeout,
    armHardTimeout,
    clearTimers,
    cleanup,
  }
}

interface TransportErrorClassificationOptions {
  externalAborted: boolean
  timedOut: boolean
  timeoutMs: number
  timeoutCode?: 'request-timeout' | 'timeout' | 'offline'
  timeoutSetsOffline?: boolean
  transportSetsOffline?: boolean
  preserveRelayError?: boolean
  onFailure?: (code: string) => void
  onOffline?: () => void
}

/**
 * Single classification rule for aborted, timed-out, and transport-failed
 * requests across every relay client path.
 */
export function classifyTransportError(
  error: unknown,
  opts: TransportErrorClassificationOptions,
): RelayError {
  if (opts.externalAborted) return abortedError()
  const timeoutSetsOffline = opts.timeoutSetsOffline ?? true
  const transportSetsOffline = opts.transportSetsOffline ?? true
  if (opts.timedOut) {
    if (opts.timeoutCode === 'timeout') {
      opts.onFailure?.('timeout')
      return new RelayError('timeout', `no response within ${opts.timeoutMs} ms`)
    }
    if (opts.timeoutCode === 'request-timeout' || !timeoutSetsOffline) {
      opts.onFailure?.('request-timeout')
      return new RelayError('request-timeout', `no response within ${opts.timeoutMs} ms`)
    }
    opts.onFailure?.('offline')
    if (transportSetsOffline) opts.onOffline?.()
    return new RelayError('offline', `no response within ${opts.timeoutMs} ms`)
  }
  if (opts.preserveRelayError === true && error instanceof RelayError) return error
  opts.onFailure?.('offline')
  if (transportSetsOffline) opts.onOffline?.()
  return new RelayError('offline', messageOf(error))
}

interface ExchangeOptions {
  timeoutMs?: number
  timeoutSetsOffline?: boolean
  transportSetsOffline?: boolean
  acceptGzip?: boolean
  extraHeaders?: Record<string, string>
}

interface ManagedFetchOptions {
  timeoutMs: number
  signal?: AbortSignal
  onceAbortListener?: boolean
  timeoutSetsOffline?: boolean
  transportSetsOffline?: boolean
  timeoutCode?: 'request-timeout' | 'timeout' | 'offline'
}

interface RelayTransportDeps {
  fetchImpl: typeof fetch
  requestTimeoutMs: number
  peerRecoveryMarginMs: number
  previewCache: PreviewCache
  currentCredentials: () => RelayCredentials | undefined
  requireCredentials: () => RelayCredentials
  getState: () => RelayState
  isStopped: () => boolean
  getCredentialsDigest: () => string | undefined
  getConnectionGeneration: () => number
  setState: (next: RelayState) => void
  noteFailure: (code: string) => void
  clearLastError: () => void
  isSnapshotUnsupported: () => boolean
  setSnapshotUnsupported: (value: boolean) => void
}

export interface RelayTransport {
  readonly requestTimeoutMs: number
  readonly peerRecoveryMarginMs: number
  failureOf(status: number, payload: unknown, mutateState?: boolean): RelayError
  noteServerRestart(error: RelayError): void
  fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response>
  fetchJsonWithTimeout(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; payload: unknown }>
  openManagedFetch(url: string, init: RequestInit, opts: ManagedFetchOptions): Promise<{ response: Response; scope: RequestAbortScope }>
  fetchDirect(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response>
  exchangeRequest(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    applySuccessState: boolean,
    opts?: { timeoutMs?: number; timeoutSetsOffline?: boolean; transportSetsOffline?: boolean },
  ): Promise<Record<string, unknown>>
  exchange(
    pathName: string,
    bodyJson: string,
    signal: AbortSignal | undefined,
    applySuccessState: boolean,
    creds: RelayCredentials,
    opts?: ExchangeOptions,
  ): Promise<Record<string, unknown>>
  postRelayJson(pathName: string, body: unknown, signal?: AbortSignal): Promise<RelayJsonResult>
  invoke(namespace: string, method: string, args: unknown, signal?: AbortSignal): Promise<unknown>
  fetchSessionSnapshot(request: SessionSnapshotRequest, signal?: AbortSignal): Promise<FetchSessionSnapshotResult>
  postEventResult(eventId: string, result: unknown, signal?: AbortSignal): Promise<unknown>
  unshare(sessionId: string, signal?: AbortSignal): Promise<void>
  http(route: string, query: string, signal?: AbortSignal): Promise<RelayHttpResult>
  upload(options: RelayUploadOptions, signal?: AbortSignal): Promise<RelayHttpResult>
}

export function createRelayTransport(deps: RelayTransportDeps): RelayTransport {
  const {
    fetchImpl,
    requestTimeoutMs,
    peerRecoveryMarginMs,
    previewCache,
    currentCredentials,
    requireCredentials,
    getState,
    isStopped,
    getCredentialsDigest,
    getConnectionGeneration,
    setState,
    noteFailure,
    clearLastError,
    isSnapshotUnsupported,
    setSnapshotUnsupported,
  } = deps

  function failureOf(status: number, payload: unknown, mutateState = true): RelayError {
    const body = isRecord(payload) ? payload : {}
    const error = isRecord(body.error) ? body.error : {}
    const code = typeof error.code === 'string' && error.code !== '' ? error.code : undefined
    const message = typeof error.message === 'string' ? error.message : undefined
    const reason = typeof body.reason === 'string' ? body.reason : undefined
    if (status === 401) {
      if (reason === 'unpaired') {
        if (mutateState) setState('revoked')
        return new RelayError('revoked', 'the pairing token was rejected by the server gateway', 401)
      }
      if (code === 'relay-unauthorized') return new RelayError('relay-unauthorized', message, 401)
    }
    if (status === 403) {
      if (reason === 'relay-only') {
        if (mutateState) setState('incompatible')
        return new RelayError('incompatible', 'the server refused the relay prefix — it is not running the 2.0.0 relay', 403)
      }
      if (code === 'not-shared' || code === 'no-session' || code === 'forbidden-method') {
        return new RelayError(code, message, 403)
      }
    }
    if (code !== undefined) return new RelayError(code, message, status, undefined, detailsOf(error))
    if (status === 502 || status === 503 || status === 504) {
      if (mutateState) {
        noteFailure('offline')
        setState('offline')
      }
      return new RelayError('offline', `the relay chain answered ${status} — the gateway is unreachable`, status)
    }
    return new RelayError(`http-${status}`, `unexpected relay response with status ${status}`, status)
  }

  function noteServerRestart(error: RelayError): void {
    if (error.code !== 'server-restart') return
    noteFailure('offline')
    setState('offline')
  }

  async function fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const scope = createRequestAbortScope(signal)
    scope.armTimeout(timeoutMs)
    try {
      return await fetchImpl(url, { ...init, signal: scope.signal })
    } finally {
      scope.cleanup()
    }
  }

  async function fetchJsonWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; payload: unknown }> {
    const scope = createRequestAbortScope(signal)
    scope.armTimeout(timeoutMs)
    try {
      const response = await fetchImpl(url, { ...init, signal: scope.signal })
      if (!response.ok) return { ok: false, payload: undefined }
      const payload = await readPayload(response)
      return { ok: true, payload }
    } finally {
      scope.cleanup()
    }
  }

  async function openManagedFetch(
    url: string,
    init: RequestInit,
    opts: ManagedFetchOptions,
  ): Promise<{ response: Response; scope: RequestAbortScope }> {
    const scope = createRequestAbortScope(opts.signal, { once: opts.onceAbortListener })
    scope.armTimeout(opts.timeoutMs)
    try {
      const response = await fetchImpl(url, { ...init, signal: scope.signal })
      return { response, scope }
    } catch (error) {
      scope.cleanup()
      throw classifyTransportError(error, {
        externalAborted: scope.externalAborted(),
        timedOut: scope.timedOut,
        timeoutMs: scope.activeTimeoutMs,
        timeoutCode: opts.timeoutCode,
        timeoutSetsOffline: opts.timeoutSetsOffline,
        transportSetsOffline: opts.transportSetsOffline,
        onFailure: noteFailure,
        onOffline: () => setState('offline'),
      })
    }
  }

  async function fetchDirect(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    if (signal?.aborted) throw abortedError()
    try {
      return await fetchImpl(url, { ...init, signal })
    } catch (error) {
      if (signal?.aborted) throw abortedError()
      throw new RelayError('offline', messageOf(error))
    }
  }

  async function exchangeRequest(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    applySuccessState: boolean,
    opts: { timeoutMs?: number; timeoutSetsOffline?: boolean; transportSetsOffline?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const timeoutMs = opts.timeoutMs ?? requestTimeoutMs
    const timeoutSetsOffline = opts.timeoutSetsOffline ?? true
    const transportSetsOffline = opts.transportSetsOffline ?? true
    const scope = createRequestAbortScope(signal)
    scope.armTimeout(timeoutMs)
    try {
      let response: Response
      try {
        response = await fetchImpl(url, { ...init, signal: scope.signal })
      } catch (error) {
        throw classifyTransportError(error, {
          externalAborted: scope.externalAborted(),
          timedOut: scope.timedOut,
          timeoutMs: scope.activeTimeoutMs,
          timeoutSetsOffline,
          transportSetsOffline,
          onFailure: noteFailure,
          onOffline: () => setState('offline'),
        })
      }
      let onProgress: (() => void) | undefined
      if (!timeoutSetsOffline) {
        scope.clearTimers()
        const rawLength = response.headers.get('content-length')
        const parsedLength =
          rawLength !== null && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : undefined
        const contentLength =
          parsedLength !== undefined && Number.isSafeInteger(parsedLength) && parsedLength >= 0
            ? parsedLength
            : undefined
        const capMs = Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS)
        if (contentLength !== undefined) {
          const bodyBudgetMs = Math.min(
            Math.max(timeoutMs, sizeBackedTimeoutMs(requestTimeoutMs, contentLength) + peerRecoveryMarginMs),
            capMs,
          )
          scope.armTimeout(bodyBudgetMs)
        } else {
          const idleMs = Math.max(requestTimeoutMs, 30_000)
          const totalCapMs = Math.max(timeoutMs, capMs)
          scope.armHardTimeout(totalCapMs)
          scope.armTimeout(idleMs)
          onProgress = () => {
            if (!scope.timedOut && !scope.signal.aborted) scope.armTimeout(idleMs)
          }
        }
      }
      let payload: unknown
      try {
        payload = await readPayload(response, onProgress, scope.signal)
      } catch (error) {
        throw classifyTransportError(error, {
          externalAborted: scope.externalAborted(),
          timedOut: scope.timedOut,
          timeoutMs: scope.activeTimeoutMs,
          timeoutSetsOffline,
          transportSetsOffline,
          preserveRelayError: true,
          onFailure: noteFailure,
          onOffline: () => setState('offline'),
        })
      }
      if (response.status >= 200 && response.status < 300 && isRecord(payload) && payload.ok === true) {
        clearLastError()
        if (applySuccessState) setState('online')
        return payload
      }
      throw failureOf(response.status, payload)
    } finally {
      scope.cleanup()
    }
  }

  async function exchange(
    pathName: string,
    bodyJson: string,
    signal: AbortSignal | undefined,
    applySuccessState: boolean,
    creds: RelayCredentials,
    opts: ExchangeOptions = {},
  ): Promise<Record<string, unknown>> {
    return exchangeRequest(
      `${creds.url}${pathName}`,
      requestInit(creds.token, bodyJson, opts.acceptGzip === true, opts.extraHeaders),
      signal,
      applySuccessState,
      opts,
    )
  }

  async function postRelayJson(pathName: string, body: unknown, signal?: AbortSignal): Promise<RelayJsonResult> {
    if (isStopped() || getState() !== 'online') {
      throw new RelayError('offline', 'the relay client is not online')
    }
    const creds = currentCredentials()
    if (creds === undefined) {
      throw new RelayError('offline', 'the relay client is not online')
    }
    if (signal?.aborted) throw abortedError()
    const digestAtStart = getCredentialsDigest()
    const genAtStart = getConnectionGeneration()
    const isCurrentConnection = (): boolean =>
      !isStopped() && getState() === 'online' && getCredentialsDigest() === digestAtStart && getConnectionGeneration() === genAtStart
    const timeoutMs = requestTimeoutMs + peerRecoveryMarginMs
    const scope = createRequestAbortScope(signal)
    scope.armTimeout(timeoutMs)
    const onFailureIfCurrent = (code: string): void => {
      if (isCurrentConnection()) noteFailure(code)
    }
    const onOfflineIfCurrent = (): void => {
      if (isCurrentConnection()) setState('offline')
    }
    try {
      let response: Response
      try {
        response = await fetchImpl(`${creds.url}${pathName}`, {
          ...requestInit(creds.token, JSON.stringify(body)),
          signal: scope.signal,
        })
      } catch (error) {
        throw classifyTransportError(error, {
          externalAborted: scope.externalAborted(),
          timedOut: scope.timedOut,
          timeoutMs,
          timeoutCode: 'timeout',
          onFailure: onFailureIfCurrent,
          onOffline: onOfflineIfCurrent,
        })
      }
      let payload: unknown
      try {
        payload = await readPayload(response, undefined, scope.signal)
      } catch (error) {
        throw classifyTransportError(error, {
          externalAborted: scope.externalAborted(),
          timedOut: scope.timedOut,
          timeoutMs,
          timeoutCode: 'timeout',
          preserveRelayError: true,
          onFailure: onFailureIfCurrent,
          onOffline: onOfflineIfCurrent,
        })
      }
      const parsed = isRecord(payload) ? payload : {}
      const errorObj = isRecord(parsed.error) ? parsed.error : {}
      const errCode = typeof errorObj.code === 'string' ? errorObj.code : undefined
      const bodyReason = typeof parsed.reason === 'string' ? parsed.reason : undefined
      if (
        (response.status === 401 && (bodyReason === 'unpaired' || errCode === 'relay-unauthorized')) ||
        (response.status === 403 && bodyReason === 'relay-only')
      ) {
        throw failureOf(response.status, payload, isCurrentConnection())
      }
      if (isRecord(payload) && typeof payload.ok === 'boolean') {
        if (response.status >= 200 && response.status < 300 && payload.ok === true && isCurrentConnection()) {
          clearLastError()
        }
        return { status: response.status, body: payload }
      }
      throw failureOf(response.status, payload, isCurrentConnection())
    } finally {
      scope.cleanup()
    }
  }

  async function invoke(namespace: string, method: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    const creds = requireCredentials()
    const bodyJson = JSON.stringify({ namespace, method, args })
    const isBinaryMethod = INVOKE_BINARY_RESULT_METHODS.has(`${namespace}/${method}`)
    if (!isBinaryMethod) {
      const payload = await exchange(INVOKE_PATH, bodyJson, signal, true, creds, {
        timeoutMs: invokeTimeoutMs(requestTimeoutMs, bodyJson, peerRecoveryMarginMs),
        timeoutSetsOffline: false,
        acceptGzip: true,
      })
      return payload.value
    }

    const requestDigest = relayCredentialsDigest(creds.url, creds.token)
    const cacheKey = `${namespace}/${method}:${canonicalJson(args)}`
    const cached = previewCache.get(cacheKey)
    const extraHeaders: Record<string, string> = {
      [BINARY_ENVELOPE_REQUEST_HEADER]: '1',
      ...(cached !== undefined ? { [IF_VERSION_HEADER]: cached.version } : {}),
    }
    let payload = await exchange(INVOKE_PATH, bodyJson, signal, true, creds, {
      timeoutMs: invokeTimeoutMs(requestTimeoutMs, bodyJson, peerRecoveryMarginMs),
      timeoutSetsOffline: false,
      acceptGzip: true,
      extraHeaders,
    })
    if (payload.notModified === true) {
      if (cached !== undefined) {
        return cached.value
      }
      payload = await exchange(INVOKE_PATH, bodyJson, signal, true, creds, {
        timeoutMs: invokeTimeoutMs(requestTimeoutMs, bodyJson, peerRecoveryMarginMs),
        timeoutSetsOffline: false,
        acceptGzip: true,
        extraHeaders: { [BINARY_ENVELOPE_REQUEST_HEADER]: '1' },
      })
    }
    if (
      !isStopped() &&
      getCredentialsDigest() === requestDigest &&
      isRecord(payload.value) &&
      typeof payload.value.version === 'string' &&
      payload.value.version !== ''
    ) {
      previewCache.set(cacheKey, payload.value.version, payload.value)
    }
    return payload.value
  }

  async function fetchSessionSnapshot(
    request: SessionSnapshotRequest,
    signal?: AbortSignal,
  ): Promise<FetchSessionSnapshotResult> {
    const creds = requireCredentials()
    if (isSnapshotUnsupported()) return { ok: false, reason: 'unsupported' }
    try {
      const payload = await exchange(SESSION_SNAPSHOT_PATH, JSON.stringify(request), signal, true, creds, {
        acceptGzip: true,
        timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
        timeoutSetsOffline: false,
        transportSetsOffline: false,
      })
      const value = payload.value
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
    } catch (error) {
      if (error instanceof RelayError && error.status === 404) {
        setSnapshotUnsupported(true)
        return { ok: false, reason: 'unsupported' }
      }
      throw error
    }
  }

  async function postEventResult(eventId: string, result: unknown, signal?: AbortSignal): Promise<unknown> {
    const creds = requireCredentials()
    const payload = await exchange(EVENT_RESULT_PATH, JSON.stringify({ eventId, result }), signal, true, creds, {
      timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
    })
    return payload.value
  }

  async function unshare(sessionId: string, signal?: AbortSignal): Promise<void> {
    const creds = requireCredentials()
    await exchange(UNSHARE_PATH, JSON.stringify({ sessionId }), signal, true, creds, {
      timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
    })
  }

  async function http(route: string, query: string, signal?: AbortSignal): Promise<RelayHttpResult> {
    const creds = requireCredentials()
    const payload = await exchange(HTTP_PATH, JSON.stringify({ route, query }), signal, true, creds, {
      timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
    })
    const value = payload.value
    if (
      !isRecord(value) ||
      typeof value.status !== 'number' ||
      !Number.isSafeInteger(value.status) ||
      typeof value.body !== 'string'
    ) {
      throw new RelayError('internal', 'the relay http answer carries no upstream response')
    }
    return {
      status: value.status,
      contentType: typeof value.contentType === 'string' ? value.contentType : undefined,
      body: value.body,
    }
  }

  async function upload(options: RelayUploadOptions, signal?: AbortSignal): Promise<RelayHttpResult> {
    const creds = requireCredentials()
    const params = new URLSearchParams()
    params.set('sessionId', options.sessionId)
    if (options.name !== undefined) params.set('name', options.name)
    if (options.mediaType !== undefined) params.set('mediaType', options.mediaType)
    const body =
      options.body ??
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.close()
        },
      })
    const payload = await exchangeRequest(
      `${creds.url}${UPLOAD_PATH}?${params.toString()}`,
      uploadInit(creds.token, body),
      signal,
      true,
      {
        timeoutMs: uploadBudgetMs(requestTimeoutMs, options.bytes, peerRecoveryMarginMs),
        timeoutSetsOffline: false,
        transportSetsOffline: false,
      },
    )
    const value = payload.value
    if (
      !isRecord(value) ||
      typeof value.status !== 'number' ||
      !Number.isSafeInteger(value.status) ||
      typeof value.body !== 'string'
    ) {
      throw new RelayError('internal', 'the relay upload answer carries no upstream response')
    }
    return {
      status: value.status,
      contentType: typeof value.contentType === 'string' ? value.contentType : undefined,
      body: value.body,
    }
  }

  return {
    requestTimeoutMs,
    peerRecoveryMarginMs,
    failureOf,
    noteServerRestart,
    fetchWithTimeout,
    fetchJsonWithTimeout,
    openManagedFetch,
    fetchDirect,
    exchangeRequest,
    exchange,
    postRelayJson,
    invoke,
    fetchSessionSnapshot,
    postEventResult,
    unshare,
    http,
    upload,
  }
}
