import { randomFillSync } from 'node:crypto'
import { ChunkedByteQueue } from './chunked-byte-queue.js'

const MASK_POOL_SIZE = 4096
const maskPool = Buffer.allocUnsafe(MASK_POOL_SIZE)
let maskOffset = MASK_POOL_SIZE

/**
 * XOR-mask (or unmask) `src` into `dst` starting at `dstOffset` using 32-bit
 * word operations with tail-byte handling. Never mutates `src`.
 */
function xorMask32(
  src: Uint8Array,
  dst: Buffer,
  dstOffset: number,
  m0: number,
  m1: number,
  m2: number,
  m3: number,
): void {
  const len = src.byteLength
  const mask32 = (m0 | (m1 << 8) | (m2 << 16) | (m3 << 24)) | 0
  let i = 0
  const alignedEnd = len - (len % 4)
  while (i < alignedEnd) {
    const val = src[i]! | (src[i + 1]! << 8) | (src[i + 2]! << 16) | (src[i + 3]! << 24)
    const x = val ^ mask32
    dst[dstOffset + i] = x & 0xff
    dst[dstOffset + i + 1] = (x >>> 8) & 0xff
    dst[dstOffset + i + 2] = (x >>> 16) & 0xff
    dst[dstOffset + i + 3] = (x >>> 24) & 0xff
    i += 4
  }
  if (i < len) {
    dst[dstOffset + i] = src[i]! ^ m0
    if (i + 1 < len) {
      dst[dstOffset + i + 1] = src[i + 1]! ^ m1
      if (i + 2 < len) {
        dst[dstOffset + i + 2] = src[i + 2]! ^ m2
      }
    }
  }
}

/**
 * Encode one RFC 6455 frame with single-allocation framing, a 4096-byte pooled
 * CSPRNG mask buffer, and 32-bit word-size XOR masking.
 *
 * - `mask: true` produces a masked client frame.
 * - `mask: false` produces an unmasked server frame.
 * - `fin` (default `true`) controls the FIN bit.
 * - Never mutates `payload` (supports `Buffer` and `Uint8Array` views).
 */
export function encodeRfc6455Frame(
  opcode: number,
  payload: Uint8Array,
  mask: boolean,
  fin = true,
): Buffer {
  const len = payload.byteLength
  const hdrLen = len < 126 ? 2 : len < 65536 ? 4 : 10
  const out = Buffer.allocUnsafe(hdrLen + (mask ? 4 : 0) + len)
  out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  const maskBit = mask ? 0x80 : 0x00
  if (len < 126) {
    out[1] = maskBit | len
  } else if (len < 65536) {
    out[1] = maskBit | 126
    out.writeUInt16BE(len, 2)
  } else {
    out[1] = maskBit | 127
    out.writeBigUInt64BE(BigInt(len), 2)
  }
  if (!mask) {
    if (len > 0) out.set(payload, hdrLen)
    return out
  }
  if (maskOffset + 4 > MASK_POOL_SIZE) {
    randomFillSync(maskPool)
    maskOffset = 0
  }
  const m0 = maskPool[maskOffset]!
  const m1 = maskPool[maskOffset + 1]!
  const m2 = maskPool[maskOffset + 2]!
  const m3 = maskPool[maskOffset + 3]!
  maskOffset += 4
  out[hdrLen] = m0
  out[hdrLen + 1] = m1
  out[hdrLen + 2] = m2
  out[hdrLen + 3] = m3
  if (len > 0) {
    xorMask32(payload, out, hdrLen + 4, m0, m1, m2, m3)
  }
  return out
}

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
    const m0 = source[headerLength]!
    const m1 = source[headerLength + 1]!
    const m2 = source[headerLength + 2]!
    const m3 = source[headerLength + 3]!
    payload = Buffer.allocUnsafe(length)
    if (length > 0) {
      xorMask32(body, payload, 0, m0, m1, m2, m3)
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
