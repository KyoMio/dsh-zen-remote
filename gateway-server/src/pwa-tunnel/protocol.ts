import { Buffer } from 'node:buffer';

export const HOSTED_MAGIC = 0x5a48;
export const HOSTED_VERSION = 0x01;
export const HOSTED_HEADER_BYTES = 16;
export const HOSTED_MAX_PAYLOAD_BYTES = 32_768;
export const HOSTED_DEFAULT_WINDOW_BYTES = 512 * 1024;
export const HOSTED_MAX_WINDOW_BYTES = 1024 * 1024;
export const HOSTED_CREDIT_THRESHOLD_RATIO = 0.5;
export const HOSTED_MAX_CONNS_PER_DEVICE = 32;

export const HostedFrameType = {
  OPEN: 0x01,
  OPEN_OK: 0x02,
  DATA: 0x03,
  CREDIT: 0x04,
  FIN: 0x05,
  RST: 0x06,
} as const;

export type HostedFrameTypeValue = (typeof HostedFrameType)[keyof typeof HostedFrameType];
export type HostedTransportMode = 'tls' | 'plain-http';

export interface HostedFrame {
  type: HostedFrameTypeValue;
  connHash: number;
  streamSeq: number;
  payload: Buffer;
}

export interface HostedOpenMeta {
  v: 1;
  routeId: string;
  generation: number;
  connId: string;
  sni: string;
  clientIp: string;
  transport?: HostedTransportMode;
}

export function isHostedFrameBuffer(buf: Buffer): boolean {
  return buf.length >= HOSTED_HEADER_BYTES && buf.readUInt16BE(0) === HOSTED_MAGIC;
}

export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function encodeHostedFrame(
  type: HostedFrameTypeValue,
  connHash: number,
  streamSeq: number,
  payload: Buffer = Buffer.alloc(0),
): Buffer {
  if (payload.length > HOSTED_MAX_PAYLOAD_BYTES) {
    throw new Error(`hosted frame payload too large: ${payload.length}`);
  }
  const out = Buffer.allocUnsafe(HOSTED_HEADER_BYTES + payload.length);
  out.writeUInt16BE(HOSTED_MAGIC, 0);
  out.writeUInt8(HOSTED_VERSION, 2);
  out.writeUInt8(type, 3);
  out.writeUInt32BE(connHash >>> 0, 4);
  out.writeUInt32BE(streamSeq >>> 0, 8);
  out.writeUInt32BE(payload.length >>> 0, 12);
  if (payload.length > 0) {
    payload.copy(out, HOSTED_HEADER_BYTES);
  }
  return out;
}

export function decodeHostedFrame(buf: Buffer): HostedFrame | null {
  if (buf.length < HOSTED_HEADER_BYTES) return null;
  if (buf.readUInt16BE(0) !== HOSTED_MAGIC) return null;
  if (buf.readUInt8(2) !== HOSTED_VERSION) return null;
  const rawType = buf.readUInt8(3);
  if (rawType < HostedFrameType.OPEN || rawType > HostedFrameType.RST) return null;
  const connHash = buf.readUInt32BE(4);
  const streamSeq = buf.readUInt32BE(8);
  const payloadLen = buf.readUInt32BE(12);
  if (payloadLen > HOSTED_MAX_PAYLOAD_BYTES) return null;
  if (buf.length !== HOSTED_HEADER_BYTES + payloadLen) return null;
  return {
    type: rawType as HostedFrameTypeValue,
    connHash,
    streamSeq,
    payload: payloadLen > 0 ? buf.subarray(HOSTED_HEADER_BYTES) : Buffer.alloc(0),
  };
}

export function encodeOpenPayload(meta: HostedOpenMeta, initialBytes: Buffer = Buffer.alloc(0)): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(meta), 'utf8');
  if (jsonBytes.length > 4096) {
    throw new Error(`hosted OPEN meta too large: ${jsonBytes.length}`);
  }
  if (2 + jsonBytes.length + initialBytes.length > HOSTED_MAX_PAYLOAD_BYTES) {
    throw new Error('hosted OPEN payload exceeds max frame size');
  }
  const out = Buffer.allocUnsafe(2 + jsonBytes.length + initialBytes.length);
  out.writeUInt16BE(jsonBytes.length, 0);
  jsonBytes.copy(out, 2);
  if (initialBytes.length > 0) {
    initialBytes.copy(out, 2 + jsonBytes.length);
  }
  return out;
}

export function parseOpenPayload(payload: Buffer): { meta: HostedOpenMeta; initialBytes: Buffer } | null {
  if (payload.length < 2) return null;
  const jsonLen = payload.readUInt16BE(0);
  if (jsonLen < 2 || jsonLen > 4096 || 2 + jsonLen > payload.length) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.subarray(2, 2 + jsonLen).toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const transport = obj['transport'];
  if (
    obj['v'] !== 1 ||
    typeof obj['routeId'] !== 'string' ||
    !/^[a-f0-9]{16,32}$/.test(obj['routeId']) ||
    typeof obj['generation'] !== 'number' ||
    !Number.isInteger(obj['generation']) ||
    obj['generation'] < 1 ||
    typeof obj['connId'] !== 'string' ||
    obj['connId'].length < 8 ||
    obj['connId'].length > 64 ||
    typeof obj['sni'] !== 'string' ||
    obj['sni'].length < 1 ||
    obj['sni'].length > 255 ||
    typeof obj['clientIp'] !== 'string' ||
    obj['clientIp'].length < 1 ||
    obj['clientIp'].length > 64 ||
    (transport !== undefined && transport !== 'tls' && transport !== 'plain-http')
  ) {
    return null;
  }
  return {
    meta: {
      v: 1,
      routeId: obj['routeId'],
      generation: obj['generation'],
      connId: obj['connId'],
      sni: obj['sni'],
      clientIp: obj['clientIp'],
      ...(transport !== undefined ? { transport } : {}),
    },
    initialBytes: payload.subarray(2 + jsonLen),
  };
}
