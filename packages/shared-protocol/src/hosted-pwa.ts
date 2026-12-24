import { Buffer } from 'node:buffer';

export const HOSTED_MAGIC = 0x5a48;
export const HOSTED_VERSION = 0x01;
export const HOSTED_HEADER_BYTES = 16;
export const HOSTED_MAX_PAYLOAD_BYTES = 32_768;
export const HOSTED_DEFAULT_WINDOW_BYTES = 512 * 1024;
export const HOSTED_MAX_WINDOW_BYTES = 1024 * 1024;
export const HOSTED_CREDIT_THRESHOLD_RATIO = 0.5;
export const HOSTED_MAX_CONNS_PER_DEVICE = 32;
export const HOSTED_OPEN_META_MAX_BYTES = 4096;
export const HOSTED_RELAY_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export const HostedFrameType = {
  OPEN: 0x01,
  OPEN_OK: 0x02,
  DATA: 0x03,
  CREDIT: 0x04,
  FIN: 0x05,
  RST: 0x06,
} as const;

export type HostedFrameTypeCode = (typeof HostedFrameType)[keyof typeof HostedFrameType];
export type HostedFrameTypeValue = HostedFrameTypeCode;

export interface HostedFrameHeader {
  magic: number;
  version: number;
  type: HostedFrameTypeCode;
  connHash: number;
  streamSeq: number;
  payloadLen: number;
}

export interface HostedFrame {
  type: HostedFrameTypeCode;
  connHash: number;
  streamSeq: number;
  payload: Buffer;
}

export type HostedTransportMode = 'tls' | 'plain-http';

export interface HostedOpenMeta {
  v: 1;
  routeId: string;
  generation: number;
  connId: string;
  sni: string;
  clientIp: string;
  transport?: HostedTransportMode | undefined;
  ingressRelayId?: string | undefined;
  homeRelayId?: string | undefined;
}

export interface EncodeOpenPayloadOptions {
  /** Optional maximum byte length of the serialized JSON metadata block (e.g. 4096 on gateway). */
  maxMetaBytes?: number | undefined;
}

export interface ParseOpenPayloadOptions {
  /** Allow legacy unprefixed JSON payloads starting with `{` (0x7b). Defaults to `false`. */
  allowLegacyUnprefixed?: boolean | undefined;
  /** Optional maximum byte length of the JSON metadata block (e.g. `HOSTED_OPEN_META_MAX_BYTES`). */
  maxMetaBytes?: number | undefined;
}

export function isHostedRelayId(value: unknown): value is string {
  return typeof value === 'string' && HOSTED_RELAY_ID_RE.test(value);
}

export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function isHostedFrameBuffer(buf: Uint8Array): boolean {
  return buf.byteLength >= HOSTED_HEADER_BYTES && buf[0] === 0x5a && buf[1] === 0x48;
}

export function decodeHostedHeader(buf: Buffer): HostedFrameHeader | null {
  if (!Buffer.isBuffer(buf) || buf.length < HOSTED_HEADER_BYTES) return null;
  const magic = buf.readUInt16BE(0);
  if (magic !== HOSTED_MAGIC) return null;
  const version = buf.readUInt8(2);
  if (version !== HOSTED_VERSION) return null;
  const type = buf.readUInt8(3);
  if (type < HostedFrameType.OPEN || type > HostedFrameType.RST) return null;
  const connHash = buf.readUInt32BE(4);
  const streamSeq = buf.readUInt32BE(8);
  const payloadLen = buf.readUInt32BE(12);
  if (payloadLen > HOSTED_MAX_PAYLOAD_BYTES) return null;
  return {
    magic,
    version,
    type: type as HostedFrameTypeCode,
    connHash,
    streamSeq,
    payloadLen,
  };
}

export function decodeHostedFrame(buf: Buffer): HostedFrame | null {
  const header = decodeHostedHeader(buf);
  if (header === null) return null;
  if (buf.length !== HOSTED_HEADER_BYTES + header.payloadLen) return null;
  return {
    type: header.type,
    connHash: header.connHash,
    streamSeq: header.streamSeq,
    payload: header.payloadLen > 0 ? buf.subarray(HOSTED_HEADER_BYTES) : Buffer.alloc(0),
  };
}

export function encodeHostedFrame(
  type: HostedFrameTypeCode,
  connHash: number,
  streamSeq: number,
  payload: Buffer = Buffer.alloc(0),
): Buffer {
  if (payload.length > HOSTED_MAX_PAYLOAD_BYTES) {
    throw new RangeError(`hosted frame payload ${payload.length} exceeds ${HOSTED_MAX_PAYLOAD_BYTES}`);
  }
  const out = Buffer.allocUnsafe(HOSTED_HEADER_BYTES + payload.length);
  out.writeUInt16BE(HOSTED_MAGIC, 0);
  out.writeUInt8(HOSTED_VERSION, 2);
  out.writeUInt8(type, 3);
  out.writeUInt32BE(connHash >>> 0, 4);
  out.writeUInt32BE(streamSeq >>> 0, 8);
  out.writeUInt32BE(payload.length >>> 0, 12);
  if (payload.length > 0) payload.copy(out, HOSTED_HEADER_BYTES);
  return out;
}

export function encodeOpenPayload(
  meta: HostedOpenMeta,
  initialBytes: Buffer = Buffer.alloc(0),
  options?: EncodeOpenPayloadOptions,
): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(meta), 'utf8');
  if (options?.maxMetaBytes !== undefined && jsonBytes.length > options.maxMetaBytes) {
    throw new RangeError(`hosted OPEN meta ${jsonBytes.length} exceeds ${options.maxMetaBytes}`);
  }
  if (2 + jsonBytes.length + initialBytes.length > HOSTED_MAX_PAYLOAD_BYTES) {
    throw new RangeError('OPEN payload exceeds hosted frame limit');
  }
  const out = Buffer.allocUnsafe(2 + jsonBytes.length + initialBytes.length);
  out.writeUInt16BE(jsonBytes.length, 0);
  jsonBytes.copy(out, 2);
  if (initialBytes.length > 0) initialBytes.copy(out, 2 + jsonBytes.length);
  return out;
}

export function parseOpenPayload(
  payload: Buffer,
  options?: ParseOpenPayloadOptions,
): { meta: HostedOpenMeta; initialBytes: Buffer } | null {
  if (!Buffer.isBuffer(payload) || payload.length < 2) return null;
  const allowLegacy = options?.allowLegacyUnprefixed === true;
  const maxMetaBytes = options?.maxMetaBytes;

  let rawJson: Buffer;
  let initialBytes: Buffer;
  if (allowLegacy && payload[0] === 0x7b) {
    if (maxMetaBytes !== undefined && payload.length > maxMetaBytes) return null;
    rawJson = payload;
    initialBytes = Buffer.alloc(0);
  } else {
    const jsonLen = payload.readUInt16BE(0);
    if (jsonLen < 2 || 2 + jsonLen > payload.length) return null;
    if (maxMetaBytes !== undefined && jsonLen > maxMetaBytes) return null;
    rawJson = payload.subarray(2, 2 + jsonLen);
    initialBytes = payload.subarray(2 + jsonLen);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const transport = obj['transport'];
  const ingressRelayId = obj['ingressRelayId'];
  const homeRelayId = obj['homeRelayId'];
  if (
    obj['v'] !== 1 ||
    typeof obj['routeId'] !== 'string' ||
    !/^[a-f0-9]{16,32}$/.test(obj['routeId']) ||
    typeof obj['generation'] !== 'number' ||
    !Number.isSafeInteger(obj['generation']) ||
    obj['generation'] < 1 ||
    typeof obj['connId'] !== 'string' ||
    obj['connId'].length < 8 ||
    obj['connId'].length > 64 ||
    typeof obj['sni'] !== 'string' ||
    obj['sni'].length === 0 ||
    obj['sni'].length > 255 ||
    typeof obj['clientIp'] !== 'string' ||
    obj['clientIp'].length === 0 ||
    obj['clientIp'].length > 64 ||
    (transport !== undefined && transport !== 'tls' && transport !== 'plain-http') ||
    (ingressRelayId !== undefined && !isHostedRelayId(ingressRelayId)) ||
    (homeRelayId !== undefined && !isHostedRelayId(homeRelayId))
  ) {
    return null;
  }

  const meta: HostedOpenMeta = {
    v: 1,
    routeId: obj['routeId'],
    generation: obj['generation'],
    connId: obj['connId'],
    sni: obj['sni'],
    clientIp: obj['clientIp'],
    ...(transport !== undefined ? { transport } : {}),
    ...(ingressRelayId !== undefined ? { ingressRelayId } : {}),
    ...(homeRelayId !== undefined ? { homeRelayId } : {}),
  };
  return { meta, initialBytes };
}
