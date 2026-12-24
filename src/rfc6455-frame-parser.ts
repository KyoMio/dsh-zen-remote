import { ChunkedByteQueue } from './chunked-byte-queue.js'

/** One decoded RFC 6455 frame from a streaming byte queue. */
export interface Rfc6455ParsedFrame {
  opcode: number
  fin: boolean
  /** Unmasked payload bytes (zero-copy subarray for unmasked frames unless `copyPayload` is set). */
  payload: Buffer
}

/** One decoded RFC 6455 frame including its verbatim wire bytes. */
export interface Rfc6455ParsedFrameWithRaw extends Rfc6455ParsedFrame {
  raw: Buffer
}

export interface Rfc6455ParseOptions {
  /** Maximum allowed declared payload length in bytes. Frames declaring more are rejected immediately on header peek. */
  maxPayloadBytes: number
  /** When true, include the frame's complete wire bytes as `raw`. Defaults to false. */
  includeRaw?: boolean
  /** When true, force independent Buffer copies for `payload` (and `raw` when `includeRaw` is set). Defaults to false. */
  copyPayload?: boolean
}

export type Rfc6455ReadResult<T extends Rfc6455ParsedFrame = Rfc6455ParsedFrame> =
  | { status: 'incomplete' }
  | { status: 'oversize'; declaredLength: bigint }
  | { status: 'frame'; frame: T }

/**
 * Attempt to read a single complete RFC 6455 frame from the front of `queue`.
 *
 * Only peeks the 2-, 4-, or 10-byte frame header until the full frame is
 * available, immediately reporting `status: 'oversize'` when the declared
 * payload length exceeds `options.maxPayloadBytes`.
 */
export function readNextRfc6455Frame(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions & { includeRaw: true },
): Rfc6455ReadResult<Rfc6455ParsedFrameWithRaw>
export function readNextRfc6455Frame(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions & { includeRaw?: false },
): Rfc6455ReadResult<Rfc6455ParsedFrame>
export function readNextRfc6455Frame(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions,
): Rfc6455ReadResult<Rfc6455ParsedFrame | Rfc6455ParsedFrameWithRaw>
export function readNextRfc6455Frame(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions,
): Rfc6455ReadResult<Rfc6455ParsedFrame | Rfc6455ParsedFrameWithRaw> {
  const remain = queue.length
  if (remain < 2) return { status: 'incomplete' }

  const head2 = queue.peekHeader(2)
  const b0 = head2[0]!
  const b1 = head2[1]!
  const fin = (b0 & 0x80) !== 0
  const opcode = b0 & 0x0f
  const masked = (b1 & 0x80) !== 0
  let length = b1 & 0x7f
  let headerLength = 2
  const maxPayloadBytes = options.maxPayloadBytes

  if (length === 126) {
    if (remain < 4) return { status: 'incomplete' }
    const head4 = queue.peekHeader(4)
    length = head4.readUInt16BE(2)
    headerLength = 4
  } else if (length === 127) {
    if (remain < 10) return { status: 'incomplete' }
    const head10 = queue.peekHeader(10)
    const declared = head10.readBigUInt64BE(2)
    if (declared > BigInt(maxPayloadBytes)) {
      return { status: 'oversize', declaredLength: declared }
    }
    length = Number(declared)
    headerLength = 10
  }

  if (length > maxPayloadBytes) {
    return { status: 'oversize', declaredLength: BigInt(length) }
  }

  const maskLength = masked ? 4 : 0
  const frameLength = headerLength + maskLength + length
  if (remain < frameLength) return { status: 'incomplete' }

  const bytes = queue.shift(frameLength)
  const includeRaw = options.includeRaw === true
  const copyPayload = options.copyPayload === true
  const raw = includeRaw ? (copyPayload ? Buffer.from(bytes) : bytes) : undefined
  const source = raw ?? bytes
  const body = source.subarray(headerLength + maskLength)

  let payload: Buffer
  if (masked) {
    const mask = source.subarray(headerLength, headerLength + maskLength)
    payload = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i += 1) {
      payload[i] = body[i]! ^ mask[i & 3]!
    }
  } else {
    payload = copyPayload ? Buffer.from(body) : body
  }

  if (raw !== undefined) {
    return { status: 'frame', frame: { opcode, fin, payload, raw } }
  }
  return { status: 'frame', frame: { opcode, fin, payload } }
}

/**
 * Drain all complete RFC 6455 frames currently queued at the front of `queue`.
 * Stops immediately with `violated: true` if a frame header declares a payload
 * length exceeding `options.maxPayloadBytes`.
 */
export function parseRfc6455FramesFromQueue(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions & { includeRaw: true },
): { frames: Rfc6455ParsedFrameWithRaw[]; violated: boolean }
export function parseRfc6455FramesFromQueue(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions & { includeRaw?: false },
): { frames: Rfc6455ParsedFrame[]; violated: boolean }
export function parseRfc6455FramesFromQueue(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions,
): { frames: Array<Rfc6455ParsedFrame | Rfc6455ParsedFrameWithRaw>; violated: boolean }
export function parseRfc6455FramesFromQueue(
  queue: ChunkedByteQueue,
  options: Rfc6455ParseOptions,
): { frames: Array<Rfc6455ParsedFrame | Rfc6455ParsedFrameWithRaw>; violated: boolean } {
  const frames: Array<Rfc6455ParsedFrame | Rfc6455ParsedFrameWithRaw> = []
  for (;;) {
    const result = readNextRfc6455Frame(queue, options)
    if (result.status === 'incomplete') break
    if (result.status === 'oversize') return { frames, violated: true }
    frames.push(result.frame)
  }
  return { frames, violated: false }
}
