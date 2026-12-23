// Node identity & signaling signature verification.
// Canonical signing payload builders and self-certifying nodeId verification live in
// shared/peer-crypto-core.ts (synced to gateway-server/src/shared/peer-crypto-core.ts).
// Verification is a trust boundary: malformed inputs always return false and never throw.
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  LOWER_HEX_PATTERN,
  buildGatewayAuthMessage,
  buildGatewayLeaveMessage,
  buildJoinKeyProofMessage,
  buildStunProbeMessage,
  normalizeNetworkId,
  normalizeNodeId,
  normalizePublicKeyHex,
  verifyEd25519,
  verifySelfCertifyingNodeId,
} from '../shared/peer-crypto-core.js';

export {
  normalizeNetworkId,
  normalizeNodeId,
  normalizePublicKeyHex,
  verifySelfCertifyingNodeId,
  verifyEd25519,
};

export interface IdentityBinding {
  nodeId: string;
  publicKeyHex: string;
}

export function gatewayAuthMessage(
  networkId: string,
  nodeId: string,
  challengeHex: string,
  timestamp: number,
  runtimeId?: string,
): Buffer {
  return buildGatewayAuthMessage({
    networkId,
    nodeId,
    challengeHex,
    timestamp,
    ...(runtimeId !== undefined ? { runtimeId } : {}),
  });
}

/**
 * Verify a gateway challenge-response signature: self-certifying nodeId is checked
 * before signature math. Malformed inputs return false.
 */
export function verifyGatewayChallengeSignature(params: {
  networkId: string;
  nodeId: string;
  publicKeyHex: string;
  challengeHex: string;
  timestamp: number;
  signatureHex: string;
  runtimeId?: string;
}): boolean {
  const { networkId, nodeId, publicKeyHex, timestamp } = params;
  if (
    typeof params.challengeHex !== 'string' ||
    params.challengeHex.length === 0 ||
    params.challengeHex.length % 2 !== 0 ||
    !LOWER_HEX_PATTERN.test(params.challengeHex.toLowerCase())
  ) {
    return false;
  }
  if (typeof timestamp !== 'number' || !Number.isInteger(timestamp)) return false;
  if (!verifySelfCertifyingNodeId(nodeId, publicKeyHex)) return false;
  if (params.runtimeId !== undefined && !/^[0-9a-f]{32}$/i.test(params.runtimeId)) return false;
  try {
    const message = gatewayAuthMessage(
      networkId.toLowerCase(),
      nodeId.toLowerCase(),
      params.challengeHex.toLowerCase(),
      timestamp,
      params.runtimeId,
    );
    return verifyEd25519(message, publicKeyHex, params.signatureHex);
  } catch {
    return false;
  }
}

export function joinKeyProofMessage(networkId: string, nodeId: string, challengeHex: string): Buffer {
  return buildJoinKeyProofMessage({ networkId, nodeId, challengeHex });
}

/** Constant-time verification of a 64-hex HMAC join-key proof; malformed inputs return false. */
export function verifyJoinKeyProofHex(params: {
  joinKey: string;
  networkId: string;
  nodeId: string;
  challengeHex: string;
  proofHex: string;
}): boolean {
  const { joinKey, proofHex } = params;
  if (typeof joinKey !== 'string' || joinKey.length === 0) return false;
  if (typeof proofHex !== 'string' || proofHex.length !== 64 || !LOWER_HEX_PATTERN.test(proofHex.toLowerCase())) return false;
  if (
    typeof params.challengeHex !== 'string' ||
    params.challengeHex.length === 0 ||
    params.challengeHex.length % 2 !== 0 ||
    !LOWER_HEX_PATTERN.test(params.challengeHex.toLowerCase())
  ) {
    return false;
  }
  try {
    const expected = createHmac('sha256', Buffer.from(joinKey, 'utf8'))
      .update(joinKeyProofMessage(params.networkId.toLowerCase(), params.nodeId.toLowerCase(), params.challengeHex.toLowerCase()))
      .digest();
    return timingSafeEqual(expected, Buffer.from(proofHex.toLowerCase(), 'hex'));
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
  return buildStunProbeMessage({
    networkId,
    nodeId,
    nonce,
    timestamp,
    ...(generation !== undefined ? { generation } : {}),
  });
}

/**
 * Verify a STUN probe signature (prevents spoofed reflexive updates).
 * `nonce` must be 2..32 even-length hex characters.
 */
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
  if (
    typeof nonce !== 'string' ||
    nonce.length < 2 ||
    nonce.length > 32 ||
    nonce.length % 2 !== 0 ||
    !LOWER_HEX_PATTERN.test(nonce.toLowerCase())
  ) {
    return false;
  }
  if (typeof timestamp !== 'number' || !Number.isInteger(timestamp)) return false;
  if (!verifySelfCertifyingNodeId(params.nodeId, params.publicKeyHex)) return false;
  const message = stunProbeMessage(
    params.networkId.toLowerCase(),
    params.nodeId.toLowerCase(),
    nonce.toLowerCase(),
    timestamp,
    params.generation,
  );
  return verifyEd25519(message, params.publicKeyHex, params.signatureHex);
}

/** Canonical voluntary leave payload: `zr-gw-leave-v1|<networkId>|<nodeId>|<timestamp>`. */
export function gatewayLeaveMessage(networkId: string, nodeId: string, timestamp: number): Buffer {
  return buildGatewayLeaveMessage({ networkId, nodeId, timestamp });
}

/** Verify a node leave request signature: self-certifying nodeId first, then Ed25519. */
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
  try {
    const message = gatewayLeaveMessage(netId, nodeId, params.timestamp);
    return verifyEd25519(message, params.publicKeyHex, params.signatureHex);
  } catch {
    return false;
  }
}
