/**
 * Peer-gateway UDP path establishment.
 * Three pieces, zero third-party deps (node:dgram / node:crypto
 * plus `./crypto.js`, `./wire.js` and `../network-interfaces.js` only):
 *
 * 1. `collectLanEndpoints()` — enumerate this machine's non-loopback
 *    IPv4 interfaces (RFC1918 plus the 100.64.0.0/10 CGNAT range that
 *    Tailscale uses) as `ip:port` punch candidates.
 *
 * 2. `probeStunNatType()` — NAT self-check against the gateway's two
 *    UDP ports with ONE local socket: the same mapping seen from two
 *    remote ports proves cone (or plain public when the reflexive ip is
 *    one of ours), different mappings prove symmetric NAT, and missing
 *    answers downgrade to `unknown` so the caller plans accordingly.
 *
 * 3. `PeerPunchManager` — the per-peer 1000ms priority hole punch.
 *    When the relay hands us a peer's candidate endpoints we fire
 *    signed HELLO bursts (one per 100ms, at most 10 rounds) at every
 *    candidate with a fresh X25519 key; an admitted peer's valid HELLO is
 *    answered immediately, and its signed ACK to our fresh nonce derives
 *    `PeerSessionCiphers` (dual-simplex AEAD). The endpoint that
 *    worked is classified `lan` (loopback, exact own-IP, or RFC1918
 *    subnet match — CGNAT/Tailscale always lands on `p2p`), with a
 *    measured RTT. If the
 *    1000ms window expires the caller gets `onPunchFallback` — go use
 *    the gateway WS relay NOW — while a silent reprobe retries on a
 *    5s/15s/60s backoff and hot-upgrades to direct on the first later
 *    success.
 *    Established paths are kept alive with 5s encrypted PING/PONG;
 *    the path is declared lost (`onDirectLost`) exactly `keepAliveMs` *
 *    `keepAliveLostFrames` (15s) after the last authenticated receive —
 *    decoupled from the PING tick — and re-enters the reprobe cycle.
 *
 * Wire shapes here are JSON control packets (`zr:1`, Ed25519-signed over
 * a domain-separated canonical line) plus sealed frames once
 * ciphers exist. All timing goes through an injectable clock so tests
 * drive the state machine deterministically while real sockets do the
 * I/O.
 */
import type { Socket as DgramSocket } from 'node:dgram';
import type { PeerIdentityKeyPair, PeerSessionCiphers } from './crypto.js';
import type { PeerFrameHeader } from './wire.js';
import type { NetworkInterfacesDict } from '../network-interfaces.js';
export declare const STUN_PROBE_DOMAIN = "zr-stun-probe-v1";
/**
 * Stateless egress fingerprint: IPv4 /24 or IPv6 /48 prefix under the same
 * fixed domain separator the edge ping header uses. Raw addresses never
 * leave this function; only the 12-char tag is compared.
 */
export declare function egressTagForIp(raw: string | null | undefined): string | null;
/** STUN's reflexive endpoint is `ip:port` (IPv6 included), so strip the port first. */
export declare function egressTagForEndpoint(endpoint: string | null | undefined): string | null;
export interface LanInterfaceInfo {
    address: string;
    family: string | number;
    internal: boolean;
}
/**
 * All non-loopback IPv4 (plus routable global/ULA IPv6 when `port6` is bound)
 * addresses of `interfaces` as punch candidates (`ip:port` / `[ipv6]:port6`).
 * Link-local 169.254/16, fe80::/10, multicast, and loopback are excluded.
 */
export declare function collectLanEndpoints(interfaces: Record<string, ReadonlyArray<LanInterfaceInfo> | undefined>, port: number, port6?: number): string[];
/**
 * Which KIND of path does this endpoint represent? `lan` when it is
 * loopback, one of `localIps` exactly, an RFC1918 private IPv4 address sharing
 * a /24 with one of our interfaces, or a ULA IPv6 address (fc00::/7) sharing
 * a /64 with one of our local IPv6 addresses.
 */
export declare function classifyPunchEndpoint(endpoint: string, localIps: string[]): 'lan' | 'p2p';
export type PeerNatType = 'public' | 'cone' | 'symmetric' | 'unknown';
export interface StunProbeResult {
    /** `ip:port` the gateway's PRIMARY port saw, or null when it never answered. */
    reflexiveEndpoint: string | null;
    natType: PeerNatType;
}
/**
 * NAT self-check against the gateway's primary port and (when
 * `altPort > 0`) its alternate port. Both ports agree → cone NAT
 * (`public` when the reflexive ip is one of this machine's own
 * addresses — no NAT at all). They disagree → symmetric NAT
 * (per-destination mappings; simple hole punching cannot work). Only
 * the primary answers → `unknown`; nothing answers → `unknown` with a
 * null endpoint.
 *
 * **Socket reuse (load-bearing)**: pass `socket` to probe from an
 * ALREADY-BOUND socket — the punch layer's own — instead of a throwaway.
 * The gateway records and re-publishes the REFLEXIVE ENDPOINT it saw, and
 * peers punch at that endpoint; only a probe from the punch socket itself
 * makes the recorded port the one peers can actually reach. A probe from a
 * temporary socket would register a port that is closed the moment the
 * probe returns, and every punch at it would fly into the void. When
 * `socket` is given it is NOT bound or closed here — the punch layer keeps
 * owning it; this function attaches its own `message` listener for the
 * probe's lifetime and removes exactly that listener on the way out (the
 * punch manager's own listeners are untouched, and its `handlePacket`
 * silently ignores non-frame `stun-reply` JSON anyway).
 *
 * Wire format (aligned with gateway-server's udp-stun.ts): the
 * probe is `{ type:'stun-probe', networkId, nodeId, publicKeyHex, nonce,
 * timestamp, signatureHex }` signed over
 * `zr-stun-probe-v1|<networkId>|<nodeId>|<nonce>|<timestamp>`; the reply
 * is parsed leniently — the gateway's
 * `{ type:'stun-reply', nonce, reflexiveIp, reflexivePort, serverPortRole }`
 * AND the legacy node shape `{ kind:'zr-stun-reply', ip, port }` both
 * count, so a node updated ahead of its gateway (or behind it) keeps
 * classifying.
 */
export declare function probeStunNatType(options: {
    primaryHost: string;
    primaryPort: number;
    altPort?: number;
    networkId: string;
    identity: PeerIdentityKeyPair;
    timeoutMs?: number;
    socket?: DgramSocket;
    generation?: number;
    interfaces?: () => NetworkInterfacesDict;
}): Promise<StunProbeResult>;
/** Sign a raw message with the node's long-term identity (64-byte sig → 128 hex). Shared with the mux's WS-relayed control envelopes. */
export declare function ed25519Sign(message: Buffer, identity: PeerIdentityKeyPair): string;
/** Verify a raw-message Ed25519 signature against a raw 32-byte public key. Never throws. */
export declare function ed25519Verify(message: Buffer, publicKeyHex: string, sigHex: string): boolean;
export type PunchClock = {
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
};
export interface DirectReadyInfo {
    mode: 'lan' | 'p2p';
    endpoint: string;
    rttMs: number;
    ciphers: PeerSessionCiphers;
}
/** Same frame-sending seam `src/peer/arq.ts` consumes after `onDirectReady`. */
export type PunchFrameSender = (frameType: number, streamId: number, payload: Uint8Array, ack: number) => void;
export interface PunchPeerInfo {
    peerNodeId: string;
    peerPublicKeyHex: string;
    lanEndpoints: string[];
    reflexiveEndpoint?: string | null;
}
export interface PunchRemoteInfo {
    address: string;
    port: number;
}
export interface PeerPunchOptions {
    networkId: string;
    identity: PeerIdentityKeyPair;
    /** Bring your own bound socket; one is created (udp4, random port) otherwise. */
    socket?: DgramSocket;
    /** Optional bound IPv6 UDP socket (`null` disables IPv6 socket creation). */
    socket6?: DgramSocket | null;
    /** Bind a dual-stack IPv6 socket even when an explicit IPv4 `socket` is supplied. */
    enableIpv6?: boolean;
    bindHost?: string;
    clock?: PunchClock;
    punchIntervalMs?: number;
    punchRounds?: number;
    punchWindowMs?: number;
    /** Silent reprobe interval from the 3rd retry on (the first two fire
     *  at 5s/15s so a dead endpoint is abandoned quickly). */
    reprobeIntervalMs?: number;
    /** Initial delays (ms) for the first two silent reprobe attempts; defaults
     *  to [5000, 15000]. Tests inject smaller values. */
    reprobeInitialDelaysMs?: readonly [number, number];
    keepAliveMs?: number;
    keepAliveLostFrames?: number;
    /** Optional delay (ms) after the initial handshake PONG before firing one
     *  follow-up probe PING so 2-sample RTT promotion completes in ~300ms
     *  instead of waiting a full 5s keepalive cycle. Disabled when omitted/0. */
    fastConfirmDelayMs?: number;
    /** Optional intra-cycle keepalive retry delay (ms). When > 0 (clamped below
     *  `keepAliveMs / 2`), an unanswered periodic PING reports a fast miss and
     *  sends one intra-cycle retry PING while preserving the original entry in the
     *  2-slot `pendingPings` ring. Disabled when omitted/0. */
    pingRetryDelayMs?: number;
    onDirectReady?: (peerNodeId: string, info: DirectReadyInfo) => void;
    onPunchFallback?: (peerNodeId: string) => void;
    onDirectLost?: (peerNodeId: string) => void;
    /** Each measured PING→PONG round trip, including the immediate handshake
     *  PING sent from `completeDirect` (T4/T5: engine RTT policy samples). */
    onRttSample?: (peerNodeId: string, rttMs: number) => void;
    /** A keepalive PING stayed unanswered for a full `keepAliveMs` cycle —
     *  fires once per consecutive silent tick while a PING is outstanding. */
    onPingUnanswered?: (peerNodeId: string) => void;
    interfaces?: () => NetworkInterfacesDict;
    onEncryptedFrame?: (header: PeerFrameHeader, plaintext: Uint8Array, rinfo: PunchRemoteInfo) => void;
}
type PunchState = 'punching' | 'direct' | 'idle';
/**
 * One UDP socket, many peers. See the module doc for the state machine.
 * After `onDirectReady`, hand `frameSenderFor(peerNodeId)` to an ARQ
 * session as its `sendFrame` and route `onEncryptedFrame` into
 * `handleFrame` — frames and keepalive share one monotonic AEAD
 * sequence per direction, exactly what the frame layer's replay window
 * requires.
 */
export declare class PeerPunchManager {
    private readonly options;
    private readonly clock;
    private readonly networkId;
    private readonly identity;
    private socket;
    private readonly ownsSocket;
    private lastSocketRecoverAt;
    private recoveringSocket;
    private socket6;
    private ownsSocket6;
    private readonly readInterfaces;
    private readonly pingRetryDelayMs;
    private readonly sessions;
    private lanEndpointList;
    private lastLocalIps;
    private closed;
    private readonly readyPromise;
    constructor(options: PeerPunchOptions);
    ready(): Promise<void>;
    private attachPrimarySocket;
    private boundPorts;
    /** This machine's non-loopback IPv4 (and routable IPv6 when bound) addresses
     *  with our bound ports. Without a prefetched snapshot it enumerates LIVE
     *  each call; a failed read keeps the last cached list. */
    lanEndpoints(prefetched?: NetworkInterfacesDict | null): string[];
    /**
     * Start (or restart) the 1000ms priority punch toward a peer: fresh
     * X25519 key, fresh nonce, HELLOs to every candidate endpoint —
     * round 0 immediately, then one round per `punchIntervalMs` up to
     * `punchRounds` total. On success the window/rounds timers are
     * cancelled; on expiry `onPunchFallback` fires exactly once and the
     * silent reprobe cycle takes over.
     */
    beginPunch(peer: PunchPeerInfo): void;
    /**
     * Entry point for every datagram on our socket — sealed frames when a
     * session has ciphers, signed JSON control packets otherwise. Public
     * so tests (and unusual socket wirings) can inject datagrams.
     */
    handlePacket(bytes: Uint8Array, rinfo: {
        address: string;
        port: number;
    }): void;
    /**
     * The ARQ seam for an established peer: assign the returned function
     * to a `PeerArqSession.sendFrame`. Every frame (application data and
     * this manager's keepalive alike) takes the next value of one
     * monotonic per-peer AEAD sequence, which is exactly what the frame
     * layer's replay window needs.
     */
    frameSenderFor(peerNodeId: string): PunchFrameSender;
    sessionCiphers(peerNodeId: string): PeerSessionCiphers | null;
    sessionRttMs(peerNodeId: string): number | null;
    peerState(peerNodeId: string): {
        state: PunchState;
        recentRxAgeMs: number | null;
    } | null;
    dropPeer(peerNodeId: string): void;
    /**
     * Trigger an out-of-band RTT probe PING for an already-direct peer when
     * `fastConfirmDelayMs > 0`, no PING is currently in flight, and the 5s
     * per-peer cooldown has elapsed.
     */
    triggerFastProbe(peerNodeId: string, withFollowUp?: boolean): boolean;
    private isLiveDirectSession;
    close(): void;
    private createSession;
    private armTimer;
    private clearSessionTimers;
    private clearPingRetryTimer;
    private clearDirectRetryTimer;
    private startDirectChallengeRetry;
    private addCandidate;
    private safeReadInterfaces;
    private refreshLanEndpoints;
    private socketForFamily;
    private startPunchRounds;
    private punchIntervalMsOrDefault;
    private punchRoundsOrDefault;
    private punchWindowMsOrDefault;
    private reprobeIntervalMsOrDefault;
    private keepAliveMsOrDefault;
    private keepAliveLostFramesOrDefault;
    private onPunchWindowExpired;
    private scheduleReprobe;
    private startKeepalive;
    private recordMissedPing;
    private armPingRetry;
    /**
     * Fire one keepalive PING with a fresh random payload. When `preservePrevious`
     * is false (e.g. a new periodic tick), any uncounted `countsForMiss` entry
     * from the previous cycle counts once and the 2-slot ring is cleared so stale
     * PONGs from superseded cycles never match. Intra-cycle retries preserve the
     * prior slot (capping at 2 entries) so delayed valid PONGs still sample RTT.
     */
    private sendPing;
    private sendHellos;
    private sendHelloAck;
    private handleControlPacket;
    private onHello;
    private onHelloAck;
    /**
     * Adopt a peer ephemeral key and (re)derive the session ciphers. The
     * working endpoint is refreshed on every call; derivation happens
     * only when the ephemeral key is actually new, and `derivedPair`
     * keeps the direct-ready callback to one shot per key pair — hot
     * upgrades (a fresh reprobe from the peer) still fire again.
     */
    private integratePeerEphemeral;
    private completeDirect;
    private onOpenedFrame;
    private sendEncryptedTo;
}
export {};
//# sourceMappingURL=punch.d.ts.map