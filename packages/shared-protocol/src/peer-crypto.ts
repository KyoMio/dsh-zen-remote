import { Buffer } from 'node:buffer';
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export const LOWER_HEX = /^[0-9a-f]+$/;
export const NODE_ID_PATTERN = /^[0-9a-f]{8}$/;
export const NETWORK_ID_PATTERN = /^[0-9a-fA-F]{16}$/;

export const GATEWAY_AUTH_DOMAIN = 'zr-gw-auth-v1';
export const GATEWAY_LEAVE_DOMAIN = 'zr-gw-leave-v1';
export const JOIN_PROOF_DOMAIN = 'zr-join-v1';
export const STUN_PROBE_DOMAIN = 'zr-stun-probe-v1';

export interface IdentityBinding {
  nodeId: string;
  publicKeyHex: string;
}

export function normalizeNetworkId(value: unknown): string | null {
  if (typeof value !== 'string' || !NETWORK_ID_PATTERN.test(value)) return null;
  return value.toLowerCase();
}

export function requireNetworkId(value: unknown, name: string): string {
  const normalized = normalizeNetworkId(value);
  if (normalized === null) {
    throw new TypeError(`${name} must be 16 hex characters`);
  }
  return normalized;
}

export function normalizeNodeId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 8 || !LOWER_HEX.test(value.toLowerCase())) return null;
  return value.toLowerCase();
}

export function normalizePublicKeyHex(value: unknown): string | null {
  if (typeof value !== 'string' || value.length !== 64 || !LOWER_HEX.test(value.toLowerCase())) return null;
  return value.toLowerCase();
}

export function requireHex(value: unknown, bytes: number, name: string): string {
  if (typeof value !== 'string' || value.length !== bytes * 2 || !LOWER_HEX.test(value.toLowerCase())) {
    throw new TypeError(`${name} must be ${bytes * 2} hex characters (${bytes} bytes)`);
  }
  return value.toLowerCase();
}

export function requireNodeId(value: unknown, name: string): string {
  return requireHex(value, 4, name);
}

export function requireChallengeHex(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length % 2 !== 0 || !LOWER_HEX.test(value.toLowerCase())) {
    throw new TypeError(`${name} must be a non-empty even-length hex string`);
  }
  return value.toLowerCase();
}

export function requireTimestamp(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${name} must be an integer number of milliseconds`);
  }
  return value;
}

export function ed25519PublicFromRaw(publicKeyHex: string): KeyObject {
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') },
    format: 'jwk',
  });
}

export function ed25519PrivateFromRaw(publicKeyHex: string, privateKeyHex: string): KeyObject {
  return createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(publicKeyHex, 'hex').toString('base64url'),
      d: Buffer.from(privateKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  });
}

/**
 * The self-certifying nodeId for one raw 32-byte public key:
 * `sha256(key bytes)` truncated to 8 lowercase hex chars (32 bits).
 */
export function deriveNodeIdFromPublicKey(publicKeyHex: string): string {
  const raw = requireHex(publicKeyHex, 32, 'publicKeyHex');
  return createHash('sha256').update(Buffer.from(raw, 'hex')).digest('hex').slice(0, 8);
}

/**
 * True iff `nodeId` is a well-formed 8-hex id (normalized case-insensitively)
 * AND matches `sha256(publicKeyHex)[0..8]`. Never throws.
 */
export function verifySelfCertifyingNodeId(nodeId: string, publicKeyHex: string): boolean {
  const id = normalizeNodeId(nodeId);
  const pub = normalizePublicKeyHex(publicKeyHex);
  if (id === null || pub === null) return false;
  return createHash('sha256').update(Buffer.from(pub, 'hex')).digest('hex').slice(0, 8) === id;
}

/** Verify a 128-hex Ed25519 signature over a prebuilt canonical message; malformed inputs return `false`. */
export function verifyEd25519(message: Buffer, publicKeyHex: string, signatureHex: string): boolean {
  const pub = normalizePublicKeyHex(publicKeyHex);
  if (pub === null) return false;
  if (typeof signatureHex !== 'string' || signatureHex.length !== 128 || !LOWER_HEX.test(signatureHex.toLowerCase())) {
    return false;
  }
  try {
    return verify(null, message, ed25519PublicFromRaw(pub), Buffer.from(signatureHex.toLowerCase(), 'hex'));
  } catch {
    return false;
  }
}

export interface GatewayChallengeMessageParams {
  networkId: string;
  nodeId: string;
  challengeHex: string;
  timestamp: number;
  runtimeId?: string | undefined;
}

export function gatewayAuthMessage(params: GatewayChallengeMessageParams): Buffer;
export function gatewayAuthMessage(
  networkId: string,
  nodeId: string,
  challengeHex: string,
  timestamp: number,
  runtimeId?: string,
): Buffer;
export function gatewayAuthMessage(
  first: GatewayChallengeMessageParams | string,
  nodeIdArg?: string,
  challengeHexArg?: string,
  timestampArg?: number,
  runtimeIdArg?: string,
): Buffer {
  if (typeof first === 'string') {
    const networkId = requireNetworkId(first, 'networkId');
    const nodeId = requireHex(nodeIdArg, 4, 'nodeId');
    const challengeHex = requireChallengeHex(challengeHexArg, 'challengeHex');
    const timestamp = requireTimestamp(timestampArg, 'timestamp');
    const runtime = runtimeIdArg === undefined ? '' : `|${requireHex(runtimeIdArg, 16, 'runtimeId')}`;
    return Buffer.from(`${GATEWAY_AUTH_DOMAIN}|${networkId}|${nodeId}|${challengeHex}|${timestamp}${runtime}`, 'utf8');
  }
  const networkId = requireNetworkId(first.networkId, 'networkId');
  const nodeId = requireHex(first.nodeId, 4, 'nodeId');
  const challengeHex = requireChallengeHex(first.challengeHex, 'challengeHex');
  const timestamp = requireTimestamp(first.timestamp, 'timestamp');
  const runtime = first.runtimeId === undefined ? '' : `|${requireHex(first.runtimeId, 16, 'runtimeId')}`;
  return Buffer.from(`${GATEWAY_AUTH_DOMAIN}|${networkId}|${nodeId}|${challengeHex}|${timestamp}${runtime}`, 'utf8');
}

export function verifyGatewayChallenge(params: {
  publicKeyHex: string;
  challengeHex: string;
  networkId: string;
  nodeId: string;
  timestamp: number;
  signatureHex: string;
  runtimeId?: string | undefined;
}): boolean {
  if (!verifySelfCertifyingNodeId(params.nodeId, params.publicKeyHex)) return false;
  if (typeof params.timestamp !== 'number' || !Number.isInteger(params.timestamp)) return false;
  try {
    const message = gatewayAuthMessage(params);
    return verifyEd25519(message, params.publicKeyHex, params.signatureHex);
  } catch {
    return false;
  }
}

export function gatewayLeaveMessage(params: { networkId: string; nodeId: string; timestamp: number }): Buffer;
export function gatewayLeaveMessage(networkId: string, nodeId: string, timestamp: number): Buffer;
export function gatewayLeaveMessage(
  first: { networkId: string; nodeId: string; timestamp: number } | string,
  nodeIdArg?: string,
  timestampArg?: number,
): Buffer {
  if (typeof first === 'string') {
    const networkId = requireNetworkId(first, 'networkId');
    const nodeId = requireHex(nodeIdArg, 4, 'nodeId');
    const timestamp = requireTimestamp(timestampArg, 'timestamp');
    return Buffer.from(`${GATEWAY_LEAVE_DOMAIN}|${networkId}|${nodeId}|${timestamp}`, 'utf8');
  }
  const networkId = requireNetworkId(first.networkId, 'networkId');
  const nodeId = requireHex(first.nodeId, 4, 'nodeId');
  const timestamp = requireTimestamp(first.timestamp, 'timestamp');
  return Buffer.from(`${GATEWAY_LEAVE_DOMAIN}|${networkId}|${nodeId}|${timestamp}`, 'utf8');
}

export function verifyGatewayLeaveSignature(params: {
  networkId: string;
  nodeId: string;
  publicKeyHex: string;
  timestamp: number;
  signatureHex: string;
}): boolean {
  const netId = normalizeNetworkId(params.networkId);
  const nodeId = normalizeNodeId(params.nodeId);
  if (netId === null || nodeId === null) return false;
  if (typeof params.timestamp !== 'number' || !Number.isInteger(params.timestamp)) return false;
  if (!verifySelfCertifyingNodeId(nodeId, params.publicKeyHex)) return false;
  const message = gatewayLeaveMessage(netId, nodeId, params.timestamp);
  return verifyEd25519(message, params.publicKeyHex, params.signatureHex);
}

export function joinKeyProofMessage(params: { networkId: string; nodeId: string; challengeHex: string }): Buffer;
export function joinKeyProofMessage(networkId: string, nodeId: string, challengeHex: string): Buffer;
export function joinKeyProofMessage(
  first: { networkId: string; nodeId: string; challengeHex: string } | string,
  nodeIdArg?: string,
  challengeHexArg?: string,
): Buffer {
  if (typeof first === 'string') {
    const networkId = requireNetworkId(first, 'networkId');
    const nodeId = requireHex(nodeIdArg, 4, 'nodeId');
    const challengeHex = requireChallengeHex(challengeHexArg, 'challengeHex');
    return Buffer.from(`${JOIN_PROOF_DOMAIN}|${networkId}|${nodeId}|${challengeHex}`, 'utf8');
  }
  const networkId = requireNetworkId(first.networkId, 'networkId');
  const nodeId = requireHex(first.nodeId, 4, 'nodeId');
  const challengeHex = requireChallengeHex(first.challengeHex, 'challengeHex');
  return Buffer.from(`${JOIN_PROOF_DOMAIN}|${networkId}|${nodeId}|${challengeHex}`, 'utf8');
}

export function computeJoinKeyProof(params: {
  joinKey: string;
  challengeHex: string;
  networkId: string;
  nodeId: string;
}): string {
  if (typeof params.joinKey !== 'string' || params.joinKey.length === 0) {
    throw new TypeError('joinKey must be a non-empty string');
  }
  const message = joinKeyProofMessage(params);
  return createHmac('sha256', Buffer.from(params.joinKey, 'utf8')).update(message).digest('hex');
}

/**
 * Constant-time verification of {@link computeJoinKeyProof} output.
 * Empty `joinKey` or malformed inputs always return `false`.
 */
export function verifyJoinKeyProof(params: {
  joinKey: string;
  challengeHex: string;
  networkId: string;
  nodeId: string;
  proofHex: string;
}): boolean {
  if (typeof params.joinKey !== 'string' || params.joinKey.length === 0) return false;
  if (typeof params.proofHex !== 'string' || params.proofHex.length !== 64 || !LOWER_HEX.test(params.proofHex.toLowerCase())) {
    return false;
  }
  try {
    const actual = createHmac('sha256', Buffer.from(params.joinKey, 'utf8'))
      .update(joinKeyProofMessage(params))
      .digest();
    return timingSafeEqual(actual, Buffer.from(params.proofHex.toLowerCase(), 'hex'));
  } catch {
    return false;
  }
}

export function stunProbeMessage(
  networkId: string,
  nodeId: string,
  nonce: string,
  timestamp: number,
  generation?: number,
): Buffer {
  return Buffer.from(
    `${STUN_PROBE_DOMAIN}|${networkId}|${nodeId}|${nonce}|${timestamp}${generation === undefined ? '' : `|${generation}`}`,
    'utf8',
  );
}

export function verifyStunProbeSignature(params: {
  networkId: string;
  nodeId: string;
  publicKeyHex: string;
  nonce: string;
  timestamp: number;
  signatureHex: string;
  generation?: number | undefined;
}): boolean {
  const { nonce, timestamp } = params;
  if (typeof nonce !== 'string' || nonce.length < 2 || nonce.length > 32 || nonce.length % 2 !== 0 || !LOWER_HEX.test(nonce.toLowerCase())) {
    return false;
  }
  if (typeof timestamp !== 'number' || !Number.isInteger(timestamp)) return false;
  const netId = normalizeNetworkId(params.networkId);
  const nodeId = normalizeNodeId(params.nodeId);
  if (netId === null || nodeId === null) return false;
  if (!verifySelfCertifyingNodeId(nodeId, params.publicKeyHex)) return false;
  const message = stunProbeMessage(netId, nodeId, nonce.toLowerCase(), timestamp, params.generation);
  return verifyEd25519(message, params.publicKeyHex, params.signatureHex);
}
