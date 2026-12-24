/**
 * Peer-gateway wire format: 28-byte big-endian routing header (re-exported from
 * `#shared-protocol/relay-frame`) plus AEAD frame sealing/unsealing built on
 * {@link PeerSessionCiphers} from `./crypto.js`.
 */

import {
  PEER_AEAD_TAG_BYTES,
  PEER_FRAME_MAGIC,
  PEER_FRAME_VERSION,
  PEER_HEADER_BYTES,
  PEER_MAX_FRAME_BYTES,
  PEER_MAX_PLAINTEXT_BYTES,
  PEER_MIN_FRAME_BYTES,
  PEER_WS_MAX_FRAME_BYTES,
  PEER_WS_MAX_PLAINTEXT_BYTES,
  PeerFrameType,
  decodeFrameHeader,
  encodeFrameHeader,
} from '#shared-protocol/relay-frame'
import type { PeerFrameHeader, PeerFrameTypeValue } from '#shared-protocol/relay-frame'
import type { PeerSessionCiphers } from './crypto.js'

export {
  PEER_AEAD_TAG_BYTES,
  PEER_FRAME_MAGIC,
  PEER_FRAME_VERSION,
  PEER_HEADER_BYTES,
  PEER_MAX_FRAME_BYTES,
  PEER_MAX_PLAINTEXT_BYTES,
  PEER_WS_MAX_FRAME_BYTES,
  PEER_WS_MAX_PLAINTEXT_BYTES,
  PeerFrameType,
  decodeFrameHeader,
  encodeFrameHeader,
}
export type { PeerFrameHeader, PeerFrameTypeValue }

/**
 * Assemble the 28B header, seal `plaintext` under it (header as AAD, seq
 * from the header) and return the full frame `header || ciphertext ||
 * tag`. Oversized plaintext throws RangeError — callers segment streams
 * well below the budget; it must never silently truncate.
 */
export function packEncryptedFrame(
  header: Omit<PeerFrameHeader, 'magic' | 'version'>,
  plaintext: Uint8Array,
  ciphers: PeerSessionCiphers,
  maxFrameBytes = PEER_MAX_FRAME_BYTES,
): Buffer {
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < PEER_MIN_FRAME_BYTES || maxFrameBytes > PEER_WS_MAX_FRAME_BYTES) {
    throw new RangeError(`maxFrameBytes must be an integer in [${PEER_MIN_FRAME_BYTES}, ${PEER_WS_MAX_FRAME_BYTES}]`)
  }
  const maxPlaintext = maxFrameBytes - PEER_HEADER_BYTES - PEER_AEAD_TAG_BYTES
  if (!ArrayBuffer.isView(plaintext) || plaintext.byteLength > maxPlaintext) {
    throw new RangeError(`plaintext must be at most ${maxPlaintext} bytes per frame, got ${ArrayBuffer.isView(plaintext) ? plaintext.byteLength : String(plaintext)}`)
  }
  const headerBuf = encodeFrameHeader({ magic: PEER_FRAME_MAGIC, version: PEER_FRAME_VERSION, ...header })
  const sealed = ciphers.seal(headerBuf, plaintext, header.seq)
  const out = Buffer.allocUnsafe(PEER_HEADER_BYTES + sealed.byteLength)
  headerBuf.copy(out, 0)
  const sealedBuf = Buffer.isBuffer(sealed) ? sealed : Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength)
  sealedBuf.copy(out, PEER_HEADER_BYTES)
  return out
}

/**
 * Route-check and open one sealed frame: length bounds, header decode,
 * then AEAD open with the frame's own seq. Every failure path — short or
 * oversized frame, bad magic/version/type, replayed or forged payload —
 * answers `null`. Never throws.
 */
export function unpackEncryptedFrame(
  frame: Uint8Array,
  ciphers: PeerSessionCiphers,
  maxFrameBytes = PEER_MAX_FRAME_BYTES,
): { header: PeerFrameHeader; plaintext: Uint8Array } | null {
  if (!ArrayBuffer.isView(frame)) return null
  const frameCap = Number.isInteger(maxFrameBytes)
    ? Math.min(PEER_WS_MAX_FRAME_BYTES, Math.max(PEER_MIN_FRAME_BYTES, maxFrameBytes))
    : PEER_MAX_FRAME_BYTES
  if (frame.byteLength < PEER_MIN_FRAME_BYTES || frame.byteLength > frameCap) return null
  const header = decodeFrameHeader(frame)
  if (!header) return null
  const view = Buffer.isBuffer(frame) ? frame : Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
  const plaintext = ciphers.open(view.subarray(0, PEER_HEADER_BYTES), view.subarray(PEER_HEADER_BYTES), header.seq)
  if (!plaintext) return null
  return { header, plaintext }
}
