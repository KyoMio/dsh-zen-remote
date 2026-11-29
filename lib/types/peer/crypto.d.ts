export interface PeerIdentityKeyPair {
    publicKeyHex: string;
    privateKeyHex: string;
    nodeId: string;
}
export declare function signRelayEdgeProof(publicKeyHex: string, privateKeyHex: string, challengeHex: string, ticket: string): string;
export declare function generatePeerIdentity(): PeerIdentityKeyPair;
/**
 * The self-certifying nodeId for one raw 32-byte public key:
 * `sha256(key bytes)` truncated to 8 lowercase hex chars (32 bits).
 */
export declare function deriveNodeIdFromPublicKey(publicKeyHex: string): string;
/**
 * True iff `nodeId` is a well-formed 8-hex id AND is exactly the hash of
 * `publicKeyHex` — the whole PKI of the peer network in one line.
 */
export declare function verifySelfCertifyingNodeId(nodeId: string, publicKeyHex: string): boolean;
export interface ParsedInviteUri {
    rawHost: string;
    hostname: string;
    port: number;
    wsUrl: string;
    httpOrigin: string;
    networkId: string;
    joinKey?: string;
    defaultTls: boolean;
}
export declare const PEER_INVITE_DEFAULT_PORT = 19393;
export declare function isLoopbackOrPrivateHostname(hostname: string): boolean;
export declare function parseInviteUri(input: string): ParsedInviteUri | null;
export declare function formatInviteUri(params: {
    host: string;
    networkId: string;
    joinKey?: string;
    tls?: boolean;
    scheme?: 'zr-net' | 'zr-nets' | 'zr-net+insecure';
}): string;
export type ParsedGatewayJoinInput = {
    kind: 'invite';
    inviteUri: string;
    parsed: ParsedInviteUri;
} | {
    kind: 'gateway';
    rawHost: string;
    hostname: string;
    port: number;
    schemeMode: 'http' | 'https' | 'auto';
    networkId?: string;
};
export declare function parseGatewayJoinInput(input: string): ParsedGatewayJoinInput | null;
export declare function buildKeylessInviteUri(params: {
    rawHost: string;
    hostname: string;
    port: number;
    tls: boolean;
    networkId: string;
}): string;
export type AssembleInviteErrorCode = 'bad-adv-gateway' | 'bad-adv-network-id' | 'bad-adv-join-key';
export declare function assembleInviteUri(input: {
    gatewayAddress: string;
    networkId: string;
    joinKey?: string;
}): {
    ok: true;
    inviteUri: string;
} | {
    ok: false;
    code: AssembleInviteErrorCode;
};
export declare function signGatewayChallenge(params: {
    privateKeyHex: string;
    publicKeyHex: string;
    challengeHex: string;
    networkId: string;
    nodeId: string;
    timestamp: number;
    runtimeId?: string;
}): string;
/**
 * Verify a gateway admission signature. The nodeId/publicKey self-
 * certification is checked BEFORE any signature math, so an identity
 * whose id is not the hash of its key is refused outright. Malformed
 * inputs answer `false` — verification is a boundary, it never throws.
 */
export declare function verifyGatewayChallenge(params: {
    publicKeyHex: string;
    challengeHex: string;
    networkId: string;
    nodeId: string;
    timestamp: number;
    signatureHex: string;
    runtimeId?: string;
}): boolean;
export declare function gatewayLeaveMessage(params: {
    networkId: string;
    nodeId: string;
    timestamp: number;
}): Buffer;
export declare function signGatewayLeave(params: {
    privateKeyHex: string;
    publicKeyHex: string;
    networkId: string;
    nodeId: string;
    timestamp: number;
}): string;
export declare function computeJoinKeyProof(params: {
    joinKey: string;
    challengeHex: string;
    networkId: string;
    nodeId: string;
}): string;
/** Constant-time verification of {@link computeJoinKeyProof} output; malformed input answers `false`. */
export declare function verifyJoinKeyProof(params: {
    joinKey: string;
    challengeHex: string;
    networkId: string;
    nodeId: string;
    proofHex: string;
}): boolean;
export interface PeerEphemeralKeyPair {
    publicKeyHex: string;
    privateKeyHex: string;
}
export declare function generateEphemeralX25519(): PeerEphemeralKeyPair;
export interface PeerHandshakeMessageParams {
    role: 'hello' | 'ack';
    networkId: string;
    srcNodeId: string;
    dstNodeId: string;
    srcEphPubHex: string;
    dstEphPubHex: string;
    nonce: string;
    timestamp: number;
}
export declare function signPeerHandshake(params: PeerHandshakeMessageParams & {
    identityPrivateKeyHex: string;
    identityPublicKeyHex: string;
}): string;
export declare function verifyPeerHandshake(params: PeerHandshakeMessageParams & {
    identityPublicKeyHex: string;
    signatureHex: string;
}): boolean;
export interface PeerDirectionCiphers {
    seal(header28: Uint8Array, plaintext: Uint8Array, seq: bigint): Uint8Array;
    open(header28: Uint8Array, sealedPayload: Uint8Array, seq: bigint): Uint8Array | null;
}
export interface PeerSessionCiphers extends PeerDirectionCiphers {
    txKeyHex: string;
    rxKeyHex: string;
}
/**
 * Derive the two strictly direction-isolated session keys from one
 * ephemeral X25519 exchange. Both sides run this symmetrically: the node
 * pair is sorted lexicographically into (low, high) and the salt carries
 * the canonical pair plus each side's ephemeral public key, so A and B
 * compute byte-identical HKDF input and split the 64-byte output into a
 * low→high key and a high→low key. Result: A's txKey === B's rxKey and
 * vice versa, and (for distinct node ids) txKey !== rxKey — no key ever
 * encrypts in both directions.
 */
export declare function derivePeerSessionCiphers(params: {
    networkId: string;
    myNodeId: string;
    peerNodeId: string;
    myEphPrivateKeyHex: string;
    myEphPublicKeyHex: string;
    peerEphPublicKeyHex: string;
}): PeerSessionCiphers;
/** HELLO 里「应答方临时钥未知」的显式占位：64 个 '0'，是 v2 串中的普通 hex 字段。 */
export declare const PEER_HS_ZERO_EPH_PUB: string;
export interface PeerHandshakeEnvelopeParams {
    kind: 'hello' | 'ack';
    networkId: string;
    identity: PeerIdentityKeyPair;
    selfEphPubHex: string;
    peerNodeId: string;
    peerEphPubHex: string | null;
    nonce: string;
    timestamp: number;
}
export declare function buildPeerHandshakeEnvelope(params: PeerHandshakeEnvelopeParams): Buffer;
export interface PeerHandshakeEnvelopeParseOptions {
    networkId: string;
    selfNodeId: string;
    nowMs: number;
    timeWindowMs: number;
}
export interface ParsedPeerHandshakeEnvelope {
    kind: 'hello' | 'ack';
    networkId: string;
    nodeId: string;
    publicKeyHex: string;
    ephPubHex: string;
    nonce: string;
    timestamp: number;
    peerNodeId: string;
    peerEphPubHex: string;
}
/**
 * 解析并验证一个 v2 握手信封（UDP 数据报与 WS 中转帧共用；WS 侧补零在函数内
 * 剥除）。返回 null 的情形：JSON/形状坏、缺 `hs: 2`、networkId 不符、自源或
 * 非指名本机、nodeId 非自证明、HELLO/ACK 对端临时钥占位不符、时间窗外（仅当
 * `timeWindowMs > 0`），或 `zr-peer-hs-v2` 验签失败——绝不降级。从不抛异常。
 */
export declare function parsePeerHandshakeEnvelope(bytes: Uint8Array, options: PeerHandshakeEnvelopeParseOptions): ParsedPeerHandshakeEnvelope | null;
//# sourceMappingURL=crypto.d.ts.map