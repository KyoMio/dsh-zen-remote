import {
  MAX_STREAM_LINE_BYTES,
  RelayError,
  STREAM_PATH,
  STREAM_UPLINK_PATH,
  messageOf,
  type RelayCredentials,
  type RelayStreamOptions,
} from './types.js'
import type { RelayTransportStateMachine } from './transport-state-machine.js'
import { parseStreamLine, readPayload, requestInit, type ExchangeTransport, type LineVerdict } from './wire.js'

export interface StreamRunnerConfig {
  fetchImpl: typeof fetch
  idleTimeoutMs: number
  requestTimeoutMs: number
  peerRecoveryMarginMs: number
  defaultFirstFrameTimeoutMs: number
  stateMachine: RelayTransportStateMachine
  transport: ExchangeTransport
}

interface DuplexUplinkPump {
  assignStreamId(streamId: string): void
  start(uplink: AsyncIterable<unknown>): void
  stop(): void
  getError(): unknown
}

function createDuplexUplinkPump(
  transport: ExchangeTransport,
  creds: RelayCredentials,
  controller: AbortController,
  timeoutMs: number,
): DuplexUplinkPump {
  let uplinkIterator: AsyncIterator<unknown> | undefined
  let uplinkError: unknown
  let pumpStopped = false
  let assignedStreamId: string | undefined
  let nextSeq = 1
  let uplinkEnded = false
  let endSent = false
  let flushing = false
  const pendingItems: unknown[] = []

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
            creds,
            { timeoutMs, timeoutSetsOffline: false },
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

  return {
    assignStreamId(streamId: string): void {
      if (assignedStreamId !== undefined) return
      assignedStreamId = streamId
      void flushUplink()
    },
    start(uplink: AsyncIterable<unknown>): void {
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
    },
    stop(): void {
      pumpStopped = true
      void Promise.resolve(uplinkIterator?.return?.()).catch(() => {})
    },
    getError(): unknown {
      return uplinkError
    },
  }
}

class NdjsonLineAccumulator {
  private pendingChunks: Uint8Array[] = []
  private pendingBytes = 0

  pushChunk(value: Uint8Array): Uint8Array[] {
    const lines: Uint8Array[] = []
    let pos = 0
    while (pos < value.byteLength) {
      const nl = value.indexOf(0x0a, pos)
      if (nl === -1) {
        const tailLen = value.byteLength - pos
        if (this.pendingBytes + tailLen > MAX_STREAM_LINE_BYTES) {
          throw new RelayError('line-too-large', `relay stream line exceeded ${MAX_STREAM_LINE_BYTES} bytes`)
        }
        this.pendingChunks.push(value.slice(pos))
        this.pendingBytes += tailLen
        break
      }
      const segLen = nl - pos
      if (this.pendingBytes + segLen > MAX_STREAM_LINE_BYTES) {
        throw new RelayError('line-too-large', `relay stream line exceeded ${MAX_STREAM_LINE_BYTES} bytes`)
      }
      lines.push(this.assembleLine(value, pos, nl, segLen))
      pos = nl + 1
    }
    return lines
  }

  flushTail(): Uint8Array | undefined {
    if (this.pendingBytes === 0) return undefined
    let tailBytes: Uint8Array
    if (this.pendingChunks.length === 1) {
      tailBytes = this.pendingChunks[0]!
    } else {
      tailBytes = new Uint8Array(this.pendingBytes)
      let offset = 0
      for (const chunk of this.pendingChunks) {
        tailBytes.set(chunk, offset)
        offset += chunk.byteLength
      }
    }
    this.pendingChunks = []
    this.pendingBytes = 0
    if (tailBytes.byteLength > 0 && tailBytes[tailBytes.byteLength - 1] === 0x0d) {
      tailBytes = tailBytes.subarray(0, tailBytes.byteLength - 1)
    }
    return tailBytes
  }

  private assembleLine(value: Uint8Array, pos: number, nl: number, segLen: number): Uint8Array {
    if (this.pendingChunks.length === 0) {
      const end = segLen > 0 && value[nl - 1] === 0x0d ? nl - 1 : nl
      return value.subarray(pos, end)
    }
    const total = this.pendingBytes + segLen
    const combined = new Uint8Array(total)
    let offset = 0
    for (const chunk of this.pendingChunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    if (segLen > 0) combined.set(value.subarray(pos, nl), offset)
    this.pendingChunks = []
    this.pendingBytes = 0
    const end = total > 0 && combined[total - 1] === 0x0d ? total - 1 : total
    return end === total ? combined : combined.subarray(0, end)
  }
}

export function openRelayStream(
  config: StreamRunnerConfig,
  namespace: string,
  method: string,
  args: unknown,
  signal?: AbortSignal,
  options?: RelayStreamOptions,
): AsyncIterable<unknown> {
  config.stateMachine.requireCredentials()
  return runRelayStream(config, namespace, method, args, signal, options)
}

async function* runRelayStream(
  config: StreamRunnerConfig,
  namespace: string,
  method: string,
  args: unknown,
  signal: AbortSignal | undefined,
  options: RelayStreamOptions | undefined,
): AsyncGenerator<unknown> {
  if (signal?.aborted) return
  const creds = config.stateMachine.requireCredentials()
  const controller = new AbortController()
  const onExternalAbort = (): void => controller.abort()
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)

  const headerTimeoutMs = config.requestTimeoutMs + config.peerRecoveryMarginMs
  const firstFrameTimeoutMs = options?.firstFrameTimeoutMs ?? config.defaultFirstFrameTimeoutMs
  const uplinkPump = createDuplexUplinkPump(config.transport, creds, controller, headerTimeoutMs)

  let idleFired = false
  let firstFrameTimedOut = false
  let firstFrameReceived = false
  let headersTimedOut = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let firstFrameTimer: ReturnType<typeof setTimeout> | undefined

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
    }, config.idleTimeoutMs)
    if (typeof idleTimer.unref === 'function') idleTimer.unref()
  }
  const disarmIdle = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }
  const armFirstFrame = (): void => {
    if (firstFrameReceived || firstFrameTimer !== undefined) return
    firstFrameTimer = setTimeout(() => {
      firstFrameTimedOut = true
      controller.abort()
    }, firstFrameTimeoutMs)
    if (typeof firstFrameTimer.unref === 'function') firstFrameTimer.unref()
  }
  const disarmFirstFrame = (): void => {
    if (firstFrameTimer !== undefined) {
      clearTimeout(firstFrameTimer)
      firstFrameTimer = undefined
    }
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
      config.stateMachine.noteServerRestart(verdict.error)
      throw verdict.error
    }
    if (verdict.kind === 'info') {
      config.stateMachine.applyInfoDelta(verdict.serverName, verdict.deviceName)
    } else if (verdict.kind === 'uplink') {
      markFirstSemanticFrame()
      uplinkPump.assignStreamId(verdict.streamId)
    }
    return false
  }

  const headerTimer = setTimeout(() => {
    headersTimedOut = true
    controller.abort()
  }, headerTimeoutMs)
  if (typeof headerTimer.unref === 'function') headerTimer.unref()

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    let response: Response
    try {
      const knownCursor =
        typeof options?.knownCursor === 'number' && Number.isSafeInteger(options.knownCursor) && options.knownCursor >= -1
          ? options.knownCursor
          : undefined
      response = await config.fetchImpl(`${creds.url}${STREAM_PATH}`, {
        ...requestInit(
          creds.token,
          JSON.stringify({
            namespace,
            method,
            args,
            ...(options?.uplink !== undefined ? { uplink: true } : {}),
            ...(options?.uplink !== undefined && options?.uplinkWindow !== undefined ? { uplinkWindow: options.uplinkWindow } : {}),
            ...(knownCursor !== undefined ? { knownCursor } : {}),
          }),
          true,
        ),
        signal: controller.signal,
      })
    } catch (error) {
      if (signal?.aborted) return
      config.stateMachine.noteFailure('offline')
      config.stateMachine.setState('offline')
      throw new RelayError('offline', headersTimedOut ? `no response within ${headerTimeoutMs} ms` : messageOf(error))
    }

    if (!response.ok) {
      let payload: unknown
      try {
        payload = await readPayload(response)
      } catch (error) {
        if (signal?.aborted) return
        if (error instanceof RelayError) throw error
        config.stateMachine.noteFailure('offline')
        config.stateMachine.setState('offline')
        throw new RelayError('offline', messageOf(error))
      }
      throw config.transport.failureOf(response.status, payload)
    }

    clearTimeout(headerTimer)
    config.stateMachine.setState('online')
    if (response.body === null) return
    armIdle()
    armFirstFrame()
    if (options?.uplink !== undefined) uplinkPump.start(options.uplink)

    const decoder = new TextDecoder('utf-8')
    const accumulator = new NdjsonLineAccumulator()
    reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      armIdle()
      if (done) break
      if (value.byteLength === 0) continue
      for (const lineBytes of accumulator.pushChunk(value)) {
        const verdict = await parseStreamLine(decoder.decode(lineBytes), decoder)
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
    const uplinkErr = uplinkPump.getError()
    if (uplinkErr !== undefined) throw uplinkErr
    if (error instanceof RelayError) throw error
    config.stateMachine.noteFailure('offline')
    config.stateMachine.setState('offline')
    throw new RelayError(
      'offline',
      firstFrameTimedOut
        ? `no first frame within ${firstFrameTimeoutMs} ms`
        : idleFired
          ? `no line received for ${config.idleTimeoutMs} ms`
          : messageOf(error),
    )
  } finally {
    disarmFirstFrame()
    disarmIdle()
    clearTimeout(headerTimer)
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    uplinkPump.stop()
    if (reader !== undefined) reader.cancel().catch(() => {})
    controller.abort()
  }
}
