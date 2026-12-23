// AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.
// Source of truth: shared/peer-crypto-core.ts
// Run `node scripts/sync-shared-core.mjs` to regenerate.
import { Buffer } from 'node:buffer';
import { createHash, createPublicKey, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export const LOWER_HEX_PATTERN = /^[0-9a-f]+$/;
export const NODE_ID_PATTERN = /^[0-9a-f]{8}$/;
export const NETWORK_ID_PATTERN = /^[0-9a-fA-F]{16}$/;

export const GATEWAY_AUTH_DOMAIN = 'zr-gw-auth-v1';
export const GATEWAY_LEAVE_DOMAIN = 'zr-gw-leave-v1';
export const JOIN_PROOF_DOMAIN = 'zr-join-v1';
export const STUN_PROBE_DOMAIN = 'zr-stun-probe-v1';

function requireHex(value: unknown, bytes: number, name: string): string {
  if (typeof value !== 'string' || value.length !== bytes * 2 || !LOWER_HEX_PATTERN.test(value.toLowerCase())) {
    throw new TypeError(`${name} must be ${bytes * 2} hex characters (${bytes} bytes)`);
  }
  return value.toLowerCase();
}

function requireNetworkIdValue(value: unknown, name: string): string {
  if (typeof value !== 'string' || !NETWORK_ID_PATTERN.test(value)) {
    throw new TypeError(`${name} must be 16 hex characters`);
  }
  return value.toLowerCase();
}

function requireChallengeHex(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length % 2 !== 0 || !LOWER_HEX_PATTERN.test(value.toLowerCase())) {
    throw new TypeError(`${name} must be a non-empty even-length hex string`);
  }
  return value.toLowerCase();
}

function requireTimestamp(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${name} must be an integer number of milliseconds`);
  }
  return value;
}

/** Normalize a 16-hex networkId (accepting uppercase or lowercase); returns null when invalid. */
export function normalizeNetworkId(value: unknown): string | null {
  if (typeof value !== 'string' || !NETWORK_ID_PATTERN.test(value)) return null;
  return value.toLowerCase();
}

/** Normalize an 8-hex nodeId; returns null when invalid. */
export function normalizeNodeId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 8 || !LOWER_HEX_PATTERN.test(value.toLowerCase())) return null;
  return value.toLowerCase();
}

/** Normalize a 64-hex (32-byte) public key; returns null when invalid. */
export function normalizePublicKeyHex(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 64 || !LOWER_HEX_PATTERN.test(value.toLowerCase())) return null;
  return value.toLowerCase();
}

/**
 * Derive the self-certifying nodeId for a raw 32-byte public key:
 * `sha256(key bytes)` truncated to 8 lowercase hex characters (32 bits).
 */
export function deriveNodeIdFromPublicKey(publicKeyHex: string): string {
  const raw = requireHex(publicKeyHex, 32, 'publicKeyHex');
  return createHash('sha256').update(Buffer.from(raw, 'hex')).digest('hex').slice(0, 8);
}

/**
 * True iff `nodeId` is a well-formed 8-hex id AND equals the hash of `publicKeyHex`.
 * Never throws on malformed inputs.
 */
export function verifySelfCertifyingNodeId(nodeId: string, publicKeyHex: string): boolean {
  const id = normalizeNodeId(nodeId);
  const pub = normalizePublicKeyHex(publicKeyHex);
  if (id === null || pub === null) return false;
  return createHash('sha256').update(Buffer.from(pub, 'hex')).digest('hex').slice(0, 8) === id;
}

/**
 * Import a raw 32-byte Ed25519 public key (64 hex chars) as a `KeyObject`.
 * JWK round-trip is the only raw-to-KeyObject path `node:crypto` offers for OKP keys.
 */
export function ed25519PublicFromRaw(publicKeyHex: string): KeyObject {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') },
    format: 'jwk',
  });
}

/** Verify a 128-hex Ed25519 signature over `message`; malformed inputs return `false`. */
export function verifyEd25519(message: Buffer, publicKeyHex: string, signatureHex: string): boolean {
  const pub = normalizePublicKeyHex(publicKeyHex);
  if (pub === null) return false;
  if (typeof signatureHex !== 'string' || signatureHex.length !== 128 || !LOWER_HEX_PATTERN.test(signatureHex.toLowerCase())) {
    return false;
  }
  try {
    return verify(null, message, ed25519PublicFromRaw(pub), Buffer.from(signatureHex.toLowerCase(), 'hex'));
  } catch {
    return false;
  }
}

export interface GatewayAuthMessageParams {
  networkId: string;
  nodeId: string;
  challengeHex: string;
  timestamp: number;
  runtimeId?: string;
}

export function buildGatewayAuthMessage(params: GatewayAuthMessageParams): Buffer {
  const networkId = requireNetworkIdValue(params.networkId, 'networkId');
  const nodeId = requireHex(params.nodeId, 4, 'nodeId');
  const challengeHex = requireChallengeHex(params.challengeHex, 'challengeHex');
  const timestamp = requireTimestamp(params.timestamp, 'timestamp');
  const runtime = params.runtimeId === undefined ? '' : `|${requireHex(params.runtimeId, 16, 'runtimeId')}`;
  return Buffer.from(`${GATEWAY_AUTH_DOMAIN}|${networkId}|${nodeId}|${challengeHex}|${timestamp}${runtime}`, 'utf8');
}

export interface JoinKeyProofMessageParams {
  networkId: string;
  nodeId: string;
  challengeHex: string;
}

export function buildJoinKeyProofMessage(params: JoinKeyProofMessageParams): Buffer {
  const networkId = requireNetworkIdValue(params.networkId, 'networkId');
  const nodeId = requireHex(params.nodeId, 4, 'nodeId');
  const challengeHex = requireChallengeHex(params.challengeHex, 'challengeHex');
  return Buffer.from(`${JOIN_PROOF_DOMAIN}|${networkId}|${nodeId}|${challengeHex}`, 'utf8');
}

export interface GatewayLeaveMessageParams {
  networkId: string;
  nodeId: string;
  timestamp: number;
}

export function buildGatewayLeaveMessage(params: GatewayLeaveMessageParams): Buffer {
  const networkId = requireNetworkIdValue(params.networkId, 'networkId');
  const nodeId = requireHex(params.nodeId, 4, 'nodeId');
  const timestamp = requireTimestamp(params.timestamp, 'timestamp');
  return Buffer.from(`${GATEWAY_LEAVE_DOMAIN}|${networkId}|${nodeId}|${timestamp}`, 'utf8');
}

export interface StunProbeMessageParams {
  networkId: string;
  nodeId: string;
  nonce: string;
  timestamp: number;
  generation?: number | undefined;
}

export function buildStunProbeMessage(params: StunProbeMessageParams): Buffer {
  const networkId = params.networkId.toLowerCase();
  const nodeId = params.nodeId.toLowerCase();
  const nonce = params.nonce.toLowerCase();
  const generationSuffix = params.generation === undefined ? '' : `|${params.generation}`;
  return Buffer.from(`${STUN_PROBE_DOMAIN}|${networkId}|${nodeId}|${nonce}|${params.timestamp}${generationSuffix}`, 'utf8');
}
