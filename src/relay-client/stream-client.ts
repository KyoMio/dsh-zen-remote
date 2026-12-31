import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import { isPlainObject as isRecord } from '../plain-object.js'
import type { RelayStreamOptions } from '../relay-client.js'
import { NdjsonLineAccumulator } from './stream-parser.js'
import {
  MAX_GUNZIP_BYTES,
  MAX_STREAM_LINE_BYTES,
  RelayError,
  infoString,
  messageOf,
  readPayload,
  requestInit,
} from './transport.js'
import type { RelayCredentials, RelayState, RelayTransport, RequestAbortScope } from './transport.js'

const STREAM_PATH = '/_dsh/zen-remote/relay/v1/stream'
const STREAM_UPLINK_PATH = '/_dsh/zen-remote/relay/v1/stream-uplink'

const gunzipAsync = promisify(gunzip)

type LineVerdict =
  | { kind: 'none' }
  | { kind: 'frame'; frame: unknown }
  | { kind: 'end' }
  | { kind: 'error'; error: RelayError }
  | { kind: 'info'; serverName?: string; deviceName?: string }
  | { kind: 'uplink'; streamId: string }

function classifyParsed(parsed: unknown): LineVerdict {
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

function classifyLine(line: string): LineVerdict {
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

export function createRelayStreamClient(deps: {
  transport: Pick<
    RelayTransport,
    'requestTimeoutMs' | 'peerRecoveryMarginMs' | 'openManagedFetch' | 'exchange' | 'failureOf' | 'noteServerRestart'
  >
  idleTimeoutMs: number
  defaultFirstFrameTimeoutMs: number
  maxStreamLineBytes?: number
  requireCredentials: () => RelayCredentials
  setState: (next: RelayState) => void
  noteFailure: (code: string) => void
  applyInfoDelta: (serverName: string | undefined, deviceName: string | undefined) => void
}) {
  const {
    transport,
    idleTimeoutMs,
    defaultFirstFrameTimeoutMs,
    requireCredentials,
    setState,
    noteFailure,
    applyInfoDelta,
  } = deps
  const { requestTimeoutMs, peerRecoveryMarginMs } = transport
  const maxStreamLineBytes = deps.maxStreamLineBytes ?? MAX_STREAM_LINE_BYTES

  function openStream(
    namespace: string,
    method: string,
    args: unknown,
    signal?: AbortSignal,
    options?: RelayStreamOptions,
  ): AsyncIterable<unknown> {
    // Eager check so an unpaired client fails at call time rather than on first next().
    requireCredentials()
    return streamLines(namespace, method, args, signal, options)
  }

  async function* streamLines(
    namespace: string,
    method: string,
    args: unknown,
    signal: AbortSignal | undefined,
    options: RelayStreamOptions | undefined,
  ): AsyncGenerator<unknown> {
    if (signal?.aborted) return
    const { url, token } = requireCredentials()

    const uplink = options?.uplink
    let uplinkIterator: AsyncIterator<unknown> | undefined
    let uplinkError: unknown
    let pumpStopped = false
    let assignedStreamId: string | undefined
    let nextSeq = 1
    let uplinkEnded = false
    let endSent = false
    let flushing = false
    const pendingItems: unknown[] = []

    let idleFired = false
    let firstFrameTimedOut = false
    let firstFrameReceived = false
    const headerTimeoutMs = requestTimeoutMs + peerRecoveryMarginMs
    const firstFrameTimeoutMs = options?.firstFrameTimeoutMs ?? defaultFirstFrameTimeoutMs
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let firstFrameTimer: ReturnType<typeof setTimeout> | undefined
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let scope: RequestAbortScope | undefined

    const disarmIdle = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
    }
    const disarmFirstFrame = (): void => {
      if (firstFrameTimer !== undefined) {
        clearTimeout(firstFrameTimer)
        firstFrameTimer = undefined
      }
    }

    try {
      const knownCursor =
        typeof options?.knownCursor === 'number' && Number.isSafeInteger(options.knownCursor) && options.knownCursor >= -1
          ? options.knownCursor
          : undefined
      let response: Response
      try {
        const opened = await transport.openManagedFetch(
          `${url}${STREAM_PATH}`,
          requestInit(
            token,
            JSON.stringify({
              namespace,
              method,
              args,
              ...(uplink !== undefined ? { uplink: true } : {}),
              ...(uplink !== undefined && options?.uplinkWindow !== undefined ? { uplinkWindow: options.uplinkWindow } : {}),
              ...(knownCursor !== undefined ? { knownCursor } : {}),
            }),
            true,
          ),
          {
            timeoutMs: headerTimeoutMs,
            signal,
            timeoutSetsOffline: true,
            transportSetsOffline: true,
          },
        )
        response = opened.response
        scope = opened.scope
      } catch (error) {
        if (signal?.aborted) return
        throw error
      }

      const activeScope = scope
      const controller = activeScope.controller

      const flushUplink = async (): Promise<void> => {
        if (flushing || pumpStopped || assignedStreamId === undefined) return
        flushing = true
        try {
          while (!pumpStopped && (pendingItems.length > 0 || (uplinkEnded && !endSent))) {
            const batch = pendingItems.splice(0, pendingItems.length)
            const sendEnd = uplinkEnded && pendingItems.length === 0 && !endSent
            if (batch.length === 0 && !sendEnd) break
            if (sendEnd) endSent = true
            const seq = nextSeq++
            try {
              await transport.exchange(
                STREAM_UPLINK_PATH,
                JSON.stringify({
                  streamId: assignedStreamId,
                  seq,
                  ...(batch.length > 0 ? { items: batch } : {}),
                  ...(sendEnd ? { end: true } : {}),
                }),
                controller.signal,
                true,
                { url, token },
                { timeoutMs: requestTimeoutMs + peerRecoveryMarginMs, timeoutSetsOffline: false },
              )
            } catch (error) {
              if (!controller.signal.aborted) {
                uplinkError = error
                controller.abort()
              }
              return
            }
          }
        } finally {
          flushing = false
        }
      }

      const armIdle = (): void => {
        if (idleTimer !== undefined) {
          const refreshable = idleTimer as unknown as { refresh?: () => void }
          if (typeof refreshable.refresh === 'function') {
            refreshable.refresh()
            return
          }
          clearTimeout(idleTimer)
        }
        idleTimer = setTimeout(() => {
          idleFired = true
          controller.abort()
        }, idleTimeoutMs)
        if (typeof idleTimer.unref === 'function') idleTimer.unref()
      }

      const armFirstFrame = (): void => {
        if (firstFrameReceived || firstFrameTimer !== undefined) return
        firstFrameTimer = setTimeout(() => {
          firstFrameTimedOut = true
          controller.abort()
        }, firstFrameTimeoutMs)
        if (typeof firstFrameTimer.unref === 'function') firstFrameTimer.unref()
      }

      const markFirstSemanticFrame = (): void => {
        if (!firstFrameReceived) {
          firstFrameReceived = true
          disarmFirstFrame()
        }
      }

      async function* emitVerdict(verdict: LineVerdict, rearmAfterYield: boolean): AsyncGenerator<unknown, boolean> {
        if (verdict.kind === 'frame') {
          markFirstSemanticFrame()
          disarmIdle()
          yield verdict.frame
          if (rearmAfterYield) armIdle()
          return false
        }
        if (verdict.kind === 'end') {
          markFirstSemanticFrame()
          return true
        }
        if (verdict.kind === 'error') {
          markFirstSemanticFrame()
          transport.noteServerRestart(verdict.error)
          throw verdict.error
        }
        if (verdict.kind === 'info') {
          applyInfoDelta(verdict.serverName, verdict.deviceName)
        } else if (verdict.kind === 'uplink' && assignedStreamId === undefined) {
          markFirstSemanticFrame()
          assignedStreamId = verdict.streamId
          void flushUplink()
        }
        return false
      }

      if (!response.ok) {
        let payload: unknown
        try {
          payload = await readPayload(response)
        } catch (error) {
          if (signal?.aborted) return
          if (error instanceof RelayError) throw error
          noteFailure('offline')
          setState('offline')
          throw new RelayError('offline', messageOf(error))
        }
        throw transport.failureOf(response.status, payload)
      }

      // 200 confirms the link is alive and ends the header phase.
      activeScope.clearTimers()
      setState('online')
      if (response.body === null) return
      armIdle()
      armFirstFrame()

      if (uplink !== undefined) {
        const iterator = uplink[Symbol.asyncIterator]()
        uplinkIterator = iterator
        void (async (): Promise<void> => {
          try {
            while (true) {
              const result = await iterator.next()
              if (result.done) break
              pendingItems.push(result.value)
              void flushUplink()
            }
            uplinkEnded = true
            void flushUplink()
          } catch (error) {
            if (!controller.signal.aborted && !pumpStopped) {
              uplinkError = error
              controller.abort()
            }
          }
        })()
      }

      const decoder = new TextDecoder('utf-8')
      const accumulator = new NdjsonLineAccumulator(
        maxStreamLineBytes,
        (limit) => new RelayError('line-too-large', `relay stream line exceeded ${limit} bytes`),
      )
      reader = response.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        armIdle()
        if (done) break
        if (value.byteLength === 0) continue
        for (const lineBytes of accumulator.pushChunk(value)) {
          const line = decoder.decode(lineBytes)
          const verdict = await parseStreamLine(line, decoder)
          if (yield* emitVerdict(verdict, true)) return
        }
      }
      const tailBytes = accumulator.flushTail()
      if (tailBytes !== undefined) {
        const tailLine = decoder.decode(tailBytes)
        if (tailLine.trim() !== '') {
          const verdict = await parseStreamLine(tailLine, decoder)
          if (yield* emitVerdict(verdict, false)) return
        }
      }
    } catch (error) {
      if (signal?.aborted) return
      if (uplinkError !== undefined) throw uplinkError
      if (error instanceof RelayError) throw error
      noteFailure('offline')
      setState('offline')
      throw new RelayError(
        'offline',
        firstFrameTimedOut
          ? `no first frame within ${firstFrameTimeoutMs} ms`
          : idleFired
            ? `no line received for ${idleTimeoutMs} ms`
            : messageOf(error),
      )
    } finally {
      disarmFirstFrame()
      disarmIdle()
      scope?.cleanup()
      pumpStopped = true
      void Promise.resolve(uplinkIterator?.return?.()).catch(() => {})
      if (reader !== undefined) reader.cancel().catch(() => {})
      scope?.controller.abort()
    }
  }

  return { openStream }
}
