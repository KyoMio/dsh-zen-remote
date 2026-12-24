import { Buffer } from 'node:buffer';

import { NODE_ID_PATTERN } from './peer-crypto.js';

/** `'ZR'` — every peer frame starts with it; anything else is not ours. */
export const PEER_FRAME_MAGIC = 0x5a52;
export const PEER_FRAME_VERSION = 0x01;
/** Fixed plaintext routing header size. */
export const PEER_HEADER_BYTES = 28;
/** aes-256-gcm auth tag size appended after the ciphertext. */
export const PEER_AEAD_TAG_BYTES = 16;
/** Smallest possible sealed frame: 28B header + 16B AEAD tag. */
export const PEER_MIN_FRAME_BYTES = PEER_HEADER_BYTES + PEER_AEAD_TAG_BYTES;
/** Hard ceiling for one UDP datagram sealed frame. */
export const PEER_MAX_FRAME_BYTES = 1200;
/** Plaintext budget per UDP frame = 1200 - 28 header - 16 tag. */
export const PEER_MAX_PLAINTEXT_BYTES = PEER_MAX_FRAME_BYTES - PEER_HEADER_BYTES - PEER_AEAD_TAG_BYTES;
/** Negotiable WS relay ceiling when both peers and the relay support jumbo frames. */
export const PEER_WS_MAX_FRAME_BYTES = 16384;
/** Plaintext budget per WS relay jumbo frame = 16384 - 28 header - 16 tag. */
export const PEER_WS_MAX_PLAINTEXT_BYTES = PEER_WS_MAX_FRAME_BYTES - PEER_HEADER_BYTES - PEER_AEAD_TAG_BYTES;

export const PeerFrameType = {
  HELLO: 0x01,
  ACK: 0x02,
  DATA: 0x03,
  SACK: 0x04,
  PING: 0x05,
  PONG: 0x06,
  RST: 0x07,
} as const;

export type PeerFrameTypeValue = (typeof PeerFrameType)[keyof typeof PeerFrameType];

export const FRAME_TYPE_MIN = PeerFrameType.HELLO;
export const FRAME_TYPE_MAX = PeerFrameType.RST;

/** HELLO (0x01) carries ~500-700B signed handshake JSON, exempt from the 256B non-HELLO control frame cap. */
export const RELAY_FRAME_TYPE_HELLO = PeerFrameType.HELLO;
/** Non-DATA and non-HELLO control frames (ACK/SACK/PING/PONG/RST) hard size cap. */
export const RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES = 256;
/** Valid relay edge identifier pattern. */
export const RELAY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** One 28-byte routing header, decoded or about to be encoded. */
export interface PeerFrameHeader {
  magic: number;
  version: number;
  frameType: number;
  /** 8 lowercase hex chars (`nodeId` half). */
  srcNodeId: string;
  /** 8 lowercase hex chars (`nodeId` half). */
  dstNodeId: string;
  streamId: number;
  seq: bigint;
  ack: number;
}

export interface RelayFrameHeader {
  srcNodeId: string;
  dstNodeId: string;
  frameType: number;
  totalBytes: number;
}

function requireNodeIdHex(value: unknown, name: string): string {
  if (typeof value !== 'string' || !NODE_ID_PATTERN.test(value.toLowerCase())) {
    throw new TypeError(`${name} must be 8 lowercase hex characters (4 bytes)`);
  }
  return value.toLowerCase();
}

function requireUint32(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${name} must be an integer in [0, 2^32)`);
  }
  return value;
}

function requireSeq(value: unknown, name: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > (1n << 64n) - 1n) {
    throw new RangeError(`${name} must be a bigint in [0, 2^64)`);
  }
  return value;
}

export function encodeFrameHeader(header: PeerFrameHeader): Buffer {
  if (header.magic !== PEER_FRAME_MAGIC) {
    throw new TypeError(`header.magic must be ${PEER_FRAME_MAGIC} (0x5a52 'ZR')`);
  }
  if (header.version !== PEER_FRAME_VERSION) {
    throw new TypeError(`header.version must be ${PEER_FRAME_VERSION}`);
  }
  if (
    typeof header.frameType !== 'number' ||
    !Number.isInteger(header.frameType) ||
    header.frameType < FRAME_TYPE_MIN ||
    header.frameType > FRAME_TYPE_MAX
  ) {
    throw new RangeError(`header.frameType must be an integer in [${FRAME_TYPE_MIN}, ${FRAME_TYPE_MAX}]`);
  }
  const srcNodeId = requireNodeIdHex(header.srcNodeId, 'header.srcNodeId');
  const dstNodeId = requireNodeIdHex(header.dstNodeId, 'header.dstNodeId');
  const streamId = requireUint32(header.streamId, 'header.streamId');
  const seq = requireSeq(header.seq, 'header.seq');
  const ack = requireUint32(header.ack, 'header.ack');
  const buf = Buffer.alloc(PEER_HEADER_BYTES);
  buf.writeUInt16BE(header.magic, 0);
  buf.writeUInt8(header.version, 2);
  buf.writeUInt8(header.frameType, 3);
  buf.write(srcNodeId, 4, 'hex');
  buf.write(dstNodeId, 8, 'hex');
  buf.writeUInt32BE(streamId, 12);
  buf.writeBigUInt64BE(seq, 16);
  buf.writeUInt32BE(ack, 24);
  return buf;
}

export function decodeFrameHeader(buf: Uint8Array): PeerFrameHeader | null {
  if (!ArrayBuffer.isView(buf) || buf.byteLength < PEER_HEADER_BYTES) return null;
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.readUInt16BE(0);
  if (magic !== PEER_FRAME_MAGIC) return null;
  const version = view.readUInt8(2);
  if (version !== PEER_FRAME_VERSION) return null;
  const frameType = view.readUInt8(3);
  if (frameType < FRAME_TYPE_MIN || frameType > FRAME_TYPE_MAX) return null;
  return {
    magic,
    version,
    frameType,
    srcNodeId: view.subarray(4, 8).toString('hex'),
    dstNodeId: view.subarray(8, 12).toString('hex'),
    streamId: view.readUInt32BE(12),
    seq: view.readBigUInt64BE(16),
    ack: view.readUInt32BE(24),
  };
}

/**
 * Read the plaintext 28B routing prefix of a relayed frame with explicit
 * `maxFrameBytes` ceiling (defaults to `PEER_MAX_FRAME_BYTES` = 1200B for UDP;
 * pass `PEER_WS_MAX_FRAME_BYTES` = 16384B for WS jumbo frames). Never throws.
 */
export function readRelayHeader(
  buf: Buffer,
  maxFrameBytes: number = PEER_MAX_FRAME_BYTES,
): RelayFrameHeader | null {
  if (!Buffer.isBuffer(buf)) return null;
  const frameCap = Number.isInteger(maxFrameBytes)
    ? Math.min(PEER_WS_MAX_FRAME_BYTES, Math.max(PEER_MIN_FRAME_BYTES, maxFrameBytes))
    : PEER_MAX_FRAME_BYTES;
  if (buf.length < PEER_MIN_FRAME_BYTES || buf.length > frameCap) return null;
  const header = decodeFrameHeader(buf);
  if (header === null) return null;
  return {
    srcNodeId: header.srcNodeId,
    dstNodeId: header.dstNodeId,
    frameType: header.frameType,
    totalBytes: buf.length,
  };
}
