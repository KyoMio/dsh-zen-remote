import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import {
  BINARY_ENVELOPE_ENCODING,
  MAX_BINARY_ENVELOPE_BYTES,
  decodeBinaryEnvelope,
} from '../invoke-binary.js'
import { isPlainObject as isRecord } from '../plain-object.js'
import {
  INVOKE_TIMEOUT_CAP_MS,
  MAX_GUNZIP_BYTES,
  RelayError,
  abortedError,
  detailsOf,
  infoString,
  messageOf,
  sizeBackedTimeoutMs,
  type RelayCredentials,
  type RelayState,
} from './types.js'

const gunzipAsync = promisify(gunzip)

export type LineVerdict =
  | { kind: 'none' }
  | { kind: 'frame'; frame: unknown }
  | { kind: 'end' }
  | { kind: 'error'; error: RelayError }
  | { kind: 'info'; serverName?: string; deviceName?: string }
  | { kind: 'uplink'; streamId: string }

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

async function readWithAbort<T>(
  startWork: () => Promise<T>,
  abortSignal?: AbortSignal,
  onAbortCancel?: () => void,
): Promise<T> {
  if (abortSignal?.aborted) {
    onAbortCancel?.()
    throw new Error('aborted')
  }
  const work = startWork()
  if (abortSignal === undefined) return work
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

async function readResponseBodyBytes(
  response: Response,
  onProgress?: () => void,
  abortSignal?: AbortSignal,
  maxBytes?: number,
): Promise<Buffer | undefined> {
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
    await readWithAbort(
      async () => {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value === undefined || value.byteLength === 0) continue
          totalBytes += value.byteLength
          if (maxBytes !== undefined && totalBytes > maxBytes) {
            cancelReader()
            throw new RelayError('bad-response', `binary envelope exceeded ${maxBytes} bytes`, response.status)
          }
          onProgress?.()
          chunks.push(value)
        }
      },
      abortSignal,
      cancelReader,
    )
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

export async function readPayload(
  response: Response,
  onProgress?: () => void,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  const zrEncoding = response.headers.get('x-zr-content-encoding')?.trim().toLowerCase()

  if (zrEncoding === BINARY_ENVELOPE_ENCODING) {
    const raw =
      (await readResponseBodyBytes(response, onProgress, abortSignal, MAX_BINARY_ENVELOPE_BYTES)) ??
      Buffer.from(await readWithAbort(() => response.arrayBuffer(), abortSignal))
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
    const raw =
      abortSignal !== undefined || onProgress !== undefined
        ? (await readResponseBodyBytes(response, onProgress, abortSignal)) ??
          Buffer.from(await readWithAbort(() => response.arrayBuffer(), abortSignal))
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
    const raw = await readResponseBodyBytes(response, onProgress, abortSignal)
    text = raw !== undefined ? raw.toString('utf8') : await readWithAbort(() => response.text(), abortSignal)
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

export function classifyParsed(parsed: unknown): LineVerdict {
  if (!isRecord(parsed)) return { kind: 'none' }
  if (parsed.type === 'frame' && 'frame' in parsed) return { kind: 'frame', frame: parsed.frame }
  if (parsed.type === 'end') return { kind: 'end' }
  if (parsed.type === 'uplink' && typeof parsed.streamId === 'string' && parsed.streamId !== '') {
    return { kind: 'uplink', streamId: parsed.streamId }
  }
  if (parsed.type === 'error') {
    const detail = isRecord(parsed.error) ? parsed.error : {}
    const code = typeof detail.code === 'string' && detail.code !== '' ? detail.code : 'internal'
    const message = typeof detail.message === 'string' ? detail.message : undefined
    const reason = typeof detail.reason === 'string' ? detail.reason : undefined
    return { kind: 'error', error: new RelayError(code, message, undefined, reason) }
  }
  if (parsed.type === 'ping') {
    const serverName = infoString(parsed.serverName)
    const deviceName = infoString(parsed.deviceName)
    if (serverName !== undefined || deviceName !== undefined) return { kind: 'info', serverName, deviceName }
  }
  return { kind: 'none' }
}

export function classifyLine(line: string): LineVerdict {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { kind: 'none' }
  }
  return classifyParsed(parsed)
}

export async function parseStreamLine(line: string, decoder: TextDecoder): Promise<LineVerdict> {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { kind: 'none' }
  }
  if (isRecord(parsed) && parsed.type === 'gz') {
    if (typeof parsed.b64 !== 'string' || parsed.b64 === '') {
      throw new RelayError('bad-response', 'malformed gz stream frame: missing b64')
    }
    const compressed = Buffer.from(parsed.b64, 'base64')
    if (compressed.byteLength === 0) {
      throw new RelayError('bad-response', 'malformed gz stream frame: empty payload')
    }
    let plain: Buffer
    try {
      plain = await gunzipAsync(compressed, { maxOutputLength: MAX_GUNZIP_BYTES })
    } catch (error) {
      throw new RelayError('bad-response', `failed to gunzip stream frame: ${messageOf(error)}`)
    }
    return classifyLine(decoder.decode(plain))
  }
  return classifyParsed(parsed)
}

export interface ExchangeStateHooks {
  setState(next: RelayState): void
  noteFailure(code: string): void
  clearLastError(): void
}

export function mapHttpFailure(status: number, payload: unknown, hooks: ExchangeStateHooks): RelayError {
  const body = isRecord(payload) ? payload : {}
  const error = isRecord(body.error) ? body.error : {}
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : undefined
  const message = typeof error.message === 'string' ? error.message : undefined
  const reason = typeof body.reason === 'string' ? body.reason : undefined
  if (status === 401) {
    if (reason === 'unpaired') {
      hooks.setState('revoked')
      return new RelayError('revoked', 'the pairing token was rejected by the server gateway', 401)
    }
    if (code === 'relay-unauthorized') return new RelayError('relay-unauthorized', message, 401)
  }
  if (status === 403) {
    if (reason === 'relay-only') {
      hooks.setState('incompatible')
      return new RelayError('incompatible', 'the server refused the relay prefix — it is not running the 2.0.0 relay', 403)
    }
    if (code === 'not-shared' || code === 'no-session' || code === 'forbidden-method') {
      return new RelayError(code, message, 403)
    }
  }
  if (code !== undefined) return new RelayError(code, message, status, undefined, detailsOf(error))
  if (status === 502 || status === 503 || status === 504) {
    hooks.noteFailure('offline')
    hooks.setState('offline')
    return new RelayError('offline', `the relay chain answered ${status} — the gateway is unreachable`, status)
  }
  return new RelayError(`http-${status}`, `unexpected relay response with status ${status}`, status)
}

export interface ExchangeOptions {
  timeoutMs?: number
  timeoutSetsOffline?: boolean
  transportSetsOffline?: boolean
  acceptGzip?: boolean
  extraHeaders?: Record<string, string>
}

export interface ExchangeTransport {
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
  failureOf(status: number, payload: unknown): RelayError
}

export function createExchangeTransport(params: {
  fetchImpl: typeof fetch
  requestTimeoutMs: number
  peerRecoveryMarginMs: number
  hooks: ExchangeStateHooks
}): ExchangeTransport {
  const { fetchImpl, requestTimeoutMs, peerRecoveryMarginMs, hooks } = params

  const failureOf = (status: number, payload: unknown): RelayError => mapHttpFailure(status, payload, hooks)

  const exchangeRequest = async (
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    applySuccessState: boolean,
    opts: { timeoutMs?: number; timeoutSetsOffline?: boolean; transportSetsOffline?: boolean } = {},
  ): Promise<Record<string, unknown>> => {
    const timeoutMs = opts.timeoutMs ?? requestTimeoutMs
    const timeoutSetsOffline = opts.timeoutSetsOffline ?? true
    const transportSetsOffline = opts.transportSetsOffline ?? true
    const controller = new AbortController()
    const onExternalAbort = (): void => controller.abort()

    let timedOut = false
    let activeTimeoutMs = timeoutMs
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
    if (signal !== undefined) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onExternalAbort)
    }
    armTimeout(timeoutMs)

    try {
      let response: Response
      try {
        response = await fetchImpl(url, { ...init, signal: controller.signal })
      } catch (error) {
        if (signal?.aborted) throw abortedError()
        if (timedOut && !timeoutSetsOffline) {
          hooks.noteFailure('request-timeout')
          throw new RelayError('request-timeout', `no response within ${activeTimeoutMs} ms`)
        }
        hooks.noteFailure('offline')
        if (transportSetsOffline) hooks.setState('offline')
        throw new RelayError('offline', timedOut ? `no response within ${activeTimeoutMs} ms` : messageOf(error))
      }

      let onProgress: (() => void) | undefined
      if (!timeoutSetsOffline) {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        const rawLength = response.headers.get('content-length')
        const parsedLength = rawLength !== null && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : undefined
        const contentLength =
          parsedLength !== undefined && Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : undefined
        const capMs = Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS)
        if (contentLength !== undefined) {
          const bodyBudgetMs = Math.min(
            Math.max(timeoutMs, sizeBackedTimeoutMs(requestTimeoutMs, contentLength) + peerRecoveryMarginMs),
            capMs,
          )
          armTimeout(bodyBudgetMs)
        } else {
          const idleMs = Math.max(requestTimeoutMs, 30_000)
          const totalCapMs = Math.max(timeoutMs, capMs)
          hardTimer = setTimeout(() => {
            timedOut = true
            activeTimeoutMs = totalCapMs
            controller.abort()
          }, totalCapMs)
          if (typeof hardTimer.unref === 'function') hardTimer.unref()
          armTimeout(idleMs)
          onProgress = () => {
            if (!timedOut && !controller.signal.aborted) armTimeout(idleMs)
          }
        }
      }

      let payload: unknown
      try {
        payload = await readPayload(response, onProgress, controller.signal)
      } catch (error) {
        if (signal?.aborted) throw abortedError()
        if (timedOut && !timeoutSetsOffline) {
          hooks.noteFailure('request-timeout')
          throw new RelayError('request-timeout', `no response within ${activeTimeoutMs} ms`)
        }
        if (error instanceof RelayError) throw error
        hooks.noteFailure('offline')
        if (transportSetsOffline) hooks.setState('offline')
        throw new RelayError('offline', timedOut ? `no response within ${activeTimeoutMs} ms` : messageOf(error))
      }

      if (response.status >= 200 && response.status < 300 && isRecord(payload) && payload.ok === true) {
        hooks.clearLastError()
        if (applySuccessState) hooks.setState('online')
        return payload
      }
      throw failureOf(response.status, payload)
    } finally {
      clearTimers()
      if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    }
  }

  const exchange = (
    pathName: string,
    bodyJson: string,
    signal: AbortSignal | undefined,
    applySuccessState: boolean,
    creds: RelayCredentials,
    opts: ExchangeOptions = {},
  ): Promise<Record<string, unknown>> =>
    exchangeRequest(
      `${creds.url}${pathName}`,
      requestInit(creds.token, bodyJson, opts.acceptGzip === true, opts.extraHeaders),
      signal,
      applySuccessState,
      opts,
    )

  return { exchangeRequest, exchange, failureOf }
}
