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

import dgram from 'node:dgram'
import { isIP } from 'node:net'
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import type { Socket as DgramSocket } from 'node:dgram'

import {
  buildPeerHandshakeEnvelope,
  derivePeerSessionCiphers,
  generateEphemeralX25519,
  parsePeerHandshakeEnvelope,
  verifySelfCertifyingNodeId,
} from './crypto.js'
import type { ParsedPeerHandshakeEnvelope, PeerEphemeralKeyPair, PeerIdentityKeyPair, PeerSessionCiphers } from './crypto.js'
import { PeerFrameType, decodeFrameHeader, packEncryptedFrame, unpackEncryptedFrame } from './wire.js'
import type { PeerFrameHeader } from './wire.js'
import { isExcludedVirtualInterface, safeNetworkInterfaces } from '../network-interfaces.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'
import { createTimerSlot } from '../timer-primitives.js'

const NODE_ID_PATTERN = /^[0-9a-f]{8}$/
const NETWORK_ID_PATTERN = /^[0-9a-fA-F]{16}$/
const HEX64 = /^[0-9a-fA-F]{64}$/
export const MAX_LAN_ENDPOINTS = 16
export const MIN_IPV6_LAN_ENDPOINTS = 4
const MAX_PUNCH_CANDIDATES = 16
const MAX_PREDICTED_PORTS = 24
const PREDICTED_FORWARD_STEPS = 20
const PREDICTED_REVERSE_STEPS = 4
const DEFAULT_SEQUENTIAL_FORWARD_STEPS = 12
const DEFAULT_SEQUENTIAL_REVERSE_STEPS = 4
export const MAX_PREDICTABLE_PORT_STRIDE = 256
const MAX_REFLEXIVE_WINDOW_RESETS = 1
export const MAX_PUNCH_START_AFTER_MS = 2_000
export const DELAYED_COORDINATE_HOLD_GRACE_MS = 50
const FAST_PROBE_COOLDOWN_MS = 5_000
const SOCKET_RECOVER_COOLDOWN_MS = 1_000
const SOCKET_RETRY_DELAYS_MS = [500, 1_000, 2_000, 5_000] as const
const HELLO_WINDOW_EXTENSION_MS = 1_000
const IDLE_REVIVAL_COOLDOWN_MS = [0, 5_000, 15_000, 60_000, 300_000] as const
export const DEFAULT_REPROBE_BACKOFF_MS = [3_000, 8_000, 25_000, 60_000, 120_000, 300_000] as const
const FATAL_UDP_SOCKET_ERROR_CODES = new Set(['ENETUNREACH', 'EINVAL', 'EBADF', 'EADDRNOTAVAIL'])

function socketRetryDelayMs(attempt: number): number {
  return SOCKET_RETRY_DELAYS_MS[Math.min(attempt, SOCKET_RETRY_DELAYS_MS.length - 1)]!
}

function isFatalUdpSocketErrorCode(code: unknown): boolean {
  return typeof code === 'string' && FATAL_UDP_SOCKET_ERROR_CODES.has(code)
}

export const STUN_PROBE_DOMAIN = 'zr-stun-probe-v1'
const EGRESS_TAG_DOMAIN = 'zr-edge-egress-v1|'

function ipv4Octets(raw: string): [number, number, number, number] | null {
  const parts = raw.split('.')
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    if (part.length > 1 && part.startsWith('0')) return null
    const value = Number(part)
    if (value > 255) return null
    out.push(value)
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!]
}

function ipv6Bytes(raw: string): Buffer | null {
  let text = raw.trim().toLowerCase()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  const zoneAt = text.indexOf('%')
  if (zoneAt >= 0) text = text.slice(0, zoneAt)
  if (text.length === 0) return null
  const halves = text.split('::')
  if (halves.length > 2) return null
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return []
    const groups: number[] = []
    for (const token of part.split(':')) {
      if (token === '') return null
      if (token.includes('.')) {
        const octets = ipv4Octets(token)
        if (octets === null) return null
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null
      groups.push(parseInt(token, 16))
    }
    return groups
  }
  const head = parseGroups(halves[0] ?? '')
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : []
  if (head === null || tail === null) return null
  let groups: number[]
  if (halves.length === 1) {
    if (head.length !== 8) return null
    groups = head
  } else {
    if (head.length + tail.length >= 8) return null
    groups = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail]
  }
  const bytes = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (groups[i] ?? 0) >> 8
    bytes[i * 2 + 1] = (groups[i] ?? 0) & 0xff
  }
  return bytes
}

/**
 * Stateless egress fingerprint: IPv4 /24 or IPv6 /48 prefix under the same
 * fixed domain separator the edge ping header uses. Raw addresses never
 * leave this function; only the 12-char tag is compared.
 */
export function egressTagForIp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const value = raw.trim()
  const v4 = ipv4Octets(value)
  if (v4 !== null) {
    return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v4|${v4[0]}.${v4[1]}.${v4[2]}.0`).digest('hex').slice(0, 12)
  }
  const v6 = ipv6Bytes(value)
  if (v6 === null) return null
  const mapped = v6.subarray(0, 10).every((byte) => byte === 0) && v6[10] === 0xff && v6[11] === 0xff
  if (mapped) {
    return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v4|${v6[12]}.${v6[13]}.${v6[14]}.0`).digest('hex').slice(0, 12)
  }
  return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v6|${v6.subarray(0, 6).toString('hex')}`).digest('hex').slice(0, 12)
}

/** STUN's reflexive endpoint is `ip:port` (IPv6 included), so strip the port first. */
export function egressTagForEndpoint(endpoint: string | null | undefined): string | null {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return null
  const value = endpoint.trim()
  if (value.startsWith('[')) {
    const close = value.indexOf(']:')
    if (close <= 1) return null
    return egressTagForIp(value.slice(1, close))
  }
  const colon = value.lastIndexOf(':')
  const ip = colon > 0 ? value.slice(0, colon) : value
  return egressTagForIp(ip)
}

export interface LanInterfaceInfo {
  address: string
  family: string | number
  internal: boolean
}

function isIPv4Family(family: string | number): boolean {
  return family === 'IPv4' || family === 4
}

function isIPv6Family(family: string | number): boolean {
  return family === 'IPv6' || family === 6
}

function parsePort(portPart: string): number | null {
  if (!/^\d+$/.test(portPart)) return null
  const port = Number(portPart)
  return port >= 1 && port <= 65535 ? port : null
}

function parseIpv6Groups(address: string): number[] | null {
  const lower = address.toLowerCase()
  if (lower.includes('%') || lower.includes('.')) return null
  const dbl = lower.indexOf('::')
  if (dbl !== -1 && lower.indexOf('::', dbl + 2) !== -1) return null
  const parseSide = (part: string): number[] | null => {
    if (part === '') return []
    const tokens = part.split(':')
    const out: number[] = []
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null
      out.push(Number.parseInt(token, 16))
    }
    return out
  }
  if (dbl === -1) {
    const groups = parseSide(lower)
    return groups !== null && groups.length === 8 ? groups : null
  }
  const head = parseSide(lower.slice(0, dbl))
  const tail = parseSide(lower.slice(dbl + 2))
  if (head === null || tail === null) return null
  const fill = 8 - head.length - tail.length
  if (fill < 1) return null
  return [...head, ...new Array<number>(fill).fill(0), ...tail]
}

function canonicalIpv6(address: string): string | null {
  const groups = parseIpv6Groups(address)
  if (!groups) return null
  return groups.map((g) => g.toString(16).padStart(4, '0')).join(':')
}

function isRoutablePunchIpv6(address: string): boolean {
  if (address.includes('%')) return false
  const groups = parseIpv6Groups(address)
  if (!groups) return false
  const allZeroExceptLast = groups.slice(0, 7).every((g) => g === 0)
  if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return false
  // Link-local fe80::/10, multicast ff00::/8, IPv4-mapped ::ffff:0:0/96
  if ((groups[0] & 0xffc0) === 0xfe80) return false
  if ((groups[0] & 0xff00) === 0xff00) return false
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return false
  return true
}

function formatEndpoint(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`
}

function requireNetworkId(value: unknown): string {
  if (typeof value !== 'string' || !NETWORK_ID_PATTERN.test(value)) {
    throw new TypeError('networkId must be 16 hex characters')
  }
  return value.toLowerCase()
}

function requireIdentity(value: unknown): PeerIdentityKeyPair {
  if (!value || typeof value !== 'object') throw new TypeError('identity must be a PeerIdentityKeyPair')
  const record = value as Record<string, unknown>
  if (typeof record.publicKeyHex !== 'string' || !HEX64.test(record.publicKeyHex)) {
    throw new TypeError('identity.publicKeyHex must be 64 hex characters')
  }
  if (typeof record.privateKeyHex !== 'string' || !HEX64.test(record.privateKeyHex)) {
    throw new TypeError('identity.privateKeyHex must be 64 hex characters')
  }
  if (typeof record.nodeId !== 'string' || !NODE_ID_PATTERN.test(record.nodeId)) {
    throw new TypeError('identity.nodeId must be 8 lowercase hex characters')
  }
  return record as unknown as PeerIdentityKeyPair
}

function parseEndpoint(endpoint: string): { host: string; port: number; family: 4 | 6 } | null {
  if (typeof endpoint !== 'string') return null
  if (endpoint.startsWith('[')) {
    const close = endpoint.indexOf(']:')
    if (close <= 1) return null
    const host = endpoint.slice(1, close)
    if (host.includes('%') || /\s/.test(host) || isIP(host) !== 6) return null
    const port = parsePort(endpoint.slice(close + 2))
    if (port === null) return null
    return { host: host.toLowerCase(), port, family: 6 }
  }
  const colon = endpoint.lastIndexOf(':')
  if (colon <= 0 || colon === endpoint.length - 1) return null
  const host = endpoint.slice(0, colon)
  if (host.includes(':') || /\s/.test(host) || isIP(host) !== 4) return null
  const port = parsePort(endpoint.slice(colon + 1))
  if (port === null) return null
  return { host, port, family: 4 }
}

/**
 * Cap a dual-stack endpoint list to `limit` while reserving up to `minIpv6`
 * slots for IPv6 (`[...]:port`) endpoints whenever both families are present,
 * so multi-IPv4 hosts cannot starve routable IPv6 candidates.
 */
export function capDualStackEndpoints(
  endpoints: readonly string[],
  limit = MAX_LAN_ENDPOINTS,
  minIpv6 = MIN_IPV6_LAN_ENDPOINTS,
): string[] {
  if (limit <= 0 || endpoints.length === 0) return []
  if (endpoints.length <= limit) return [...endpoints]
  const ipv4: string[] = []
  const ipv6: string[] = []
  for (const ep of endpoints) {
    if (ep.startsWith('[')) {
      ipv6.push(ep)
    } else {
      ipv4.push(ep)
    }
  }
  const reservedIpv6 = Math.min(Math.max(0, minIpv6), limit)
  const ipv6Take = Math.min(ipv6.length, Math.max(reservedIpv6, limit - ipv4.length))
  const ipv4Take = Math.min(ipv4.length, limit - ipv6Take)
  return [...ipv4.slice(0, ipv4Take), ...ipv6.slice(0, ipv6Take)]
}

/**
 * All non-loopback IPv4 (when `port` is bound) plus routable global/ULA IPv6
 * (when `port6` is bound) addresses of `interfaces` as punch candidates
 * (`ip:port` / `[ipv6]:port6`). Excluded virtual interfaces, link-local
 * 169.254/16, fe80::/10, multicast, and loopback are excluded; results are
 * capped to `MAX_LAN_ENDPOINTS` with a reserved dual-stack IPv6 quota.
 */
export function collectLanEndpoints(
  interfaces: Record<string, ReadonlyArray<LanInterfaceInfo> | undefined>,
  port: number,
  port6?: number,
): string[] {
  const ipv4: string[] = []
  const ipv6: string[] = []
  const seen = new Set<string>()
  const includeIpv4 = Number.isInteger(port) && port > 0 && port <= 65535
  const includeIpv6 = typeof port6 === 'number' && Number.isInteger(port6) && port6 > 0 && port6 <= 65535
  for (const [name, list] of Object.entries(interfaces)) {
    if (isExcludedVirtualInterface(name)) continue
    for (const entry of list ?? []) {
      if (entry.internal) continue
      const address = entry.address
      if (typeof address !== 'string') continue
      if (isIPv4Family(entry.family)) {
        if (!includeIpv4) continue
        if (address.startsWith('127.') || address.startsWith('169.254.')) continue
        const formatted = `${address}:${port}`
        if (!seen.has(formatted)) {
          seen.add(formatted)
          ipv4.push(formatted)
        }
      } else if (includeIpv6 && isIPv6Family(entry.family)) {
        if (isIP(address) !== 6 || !isRoutablePunchIpv6(address)) continue
        const formatted = `[${address.toLowerCase()}]:${port6}`
        if (!seen.has(formatted)) {
          seen.add(formatted)
          ipv6.push(formatted)
        }
      }
    }
  }
  return capDualStackEndpoints([...ipv4, ...ipv6], MAX_LAN_ENDPOINTS, MIN_IPV6_LAN_ENDPOINTS)
}

/**
 * Which KIND of path does this endpoint represent? `lan` when it is
 * loopback, one of `localIps` exactly, an RFC1918 private IPv4 address sharing
 * a /24 with one of our interfaces, or a ULA IPv6 address (fc00::/7) sharing
 * a /64 with one of our local IPv6 addresses.
 */
export function classifyPunchEndpoint(endpoint: string, localIps: string[]): 'lan' | 'p2p' {
  const parsed = parseEndpoint(endpoint)
  if (!parsed) return 'p2p'
  const ip = parsed.host
  if (parsed.family === 6) {
    const groups = parseIpv6Groups(ip)
    const canon = canonicalIpv6(ip)
    if (!groups || !canon) return 'p2p'
    if (canon === '0000:0000:0000:0000:0000:0000:0000:0001') return 'lan'
    const localV6Groups = localIps
      .filter((local) => isIP(local) === 6)
      .map((local) => parseIpv6Groups(local))
      .filter((g): g is number[] => g !== null)
    if (localV6Groups.some((g) => g.every((part, idx) => part === groups[idx]))) return 'lan'
    // ULA fc00::/7 sharing a /64 is treated as LAN; global unicast IPv6 is p2p.
    if ((groups[0] & 0xfe00) === 0xfc00) {
      return localV6Groups.some((g) =>
        (g[0] & 0xfe00) === 0xfc00 && g[0] === groups[0] && g[1] === groups[1] && g[2] === groups[2] && g[3] === groups[3]
      ) ? 'lan' : 'p2p'
    }
    return 'p2p'
  }
  if (ip.startsWith('127.')) return 'lan'
  if (localIps.includes(ip)) return 'lan'
  const isPrivate = ip.startsWith('10.')
    || ip.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  const isCgnat = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
  // CGNAT (Tailscale overlay) is never lan: a /24 share with a tailnet
  // interface does not mean a local link — the tunnel may ride a relay.
  if (isCgnat) return 'p2p'
  if (!isPrivate) return 'p2p'
  const slash24 = (value: string) => value.split('.').slice(0, 3).join('.')
  return localIps.some((local) => slash24(local) === slash24(ip)) ? 'lan' : 'p2p'
}

export type PeerNatType = 'public' | 'cone' | 'symmetric' | 'unknown'
export type StunProbeStatus = 'ok' | 'partial' | 'timeout'

export interface StunProbeResult {
  /** `ip:port` the gateway's PRIMARY port saw, or null when it never answered. */
  reflexiveEndpoint: string | null
  natType: PeerNatType
  /** Observed `alt.port - primary.port` when primary and alt IPs match and ports differ. */
  portDelta?: number
  /** The socket refused the send or died before any answer: a transport
   *  failure, not a silent STUN server. Callers classify it as `error`. */
  transportError?: boolean
}

function isReflexiveIpLocal(ip: string, interfacesReader?: () => NetworkInterfacesDict): boolean {
  if (ip.startsWith('127.')) return true
  const nets = safeNetworkInterfaces(interfacesReader)
  if (nets === null) return false
  for (const [name, list] of Object.entries(nets)) {
    if (isExcludedVirtualInterface(name)) continue
    for (const entry of list ?? []) {
      if (isIPv4Family(entry.family) && !entry.internal && entry.address === ip) return true
    }
  }
  return false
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
export async function probeStunNatType(options: {
  primaryHost: string
  primaryPort: number
  altPort?: number
  networkId: string
  identity: PeerIdentityKeyPair
  timeoutMs?: number
  socket?: DgramSocket
  generation?: number
  interfaces?: () => NetworkInterfacesDict
  /** Cancels an in-flight probe: clears every timer and socket listener and
   *  resolves `{ reflexiveEndpoint: null, natType: 'unknown' }` immediately.
   *  The reused socket is left open and otherwise untouched. */
  signal?: AbortSignal
}): Promise<StunProbeResult> {
  const primaryHost = options.primaryHost
  if (typeof primaryHost !== 'string' || primaryHost.length === 0) {
    throw new TypeError('primaryHost must be a non-empty string')
  }
  if (!Number.isInteger(options.primaryPort) || (options.primaryPort as number) < 1 || (options.primaryPort as number) > 65535) {
    throw new RangeError('primaryPort must be an integer in [1, 65535]')
  }
  const altPort = options.altPort ?? 0
  if (!Number.isInteger(altPort) || altPort < 0 || altPort > 65535) {
    throw new RangeError('altPort must be an integer in [0, 65535]')
  }
  const networkId = requireNetworkId(options.networkId)
  const identity = requireIdentity(options.identity)
  const timeoutMs = options.timeoutMs ?? 500
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new RangeError('timeoutMs must be an integer ≥ 1')
  const reused = options.socket
  if (reused !== undefined && typeof reused.send !== 'function') {
    throw new TypeError('socket must be a dgram Socket when provided')
  }
  const signal = options.signal
  if (signal?.aborted === true) return { reflexiveEndpoint: null, natType: 'unknown' }

  // Reuse path: no bind, no close — the punch layer keeps the socket. Our
  // own `message` listener is tracked so ONLY it is removed on exit.
  let socket: DgramSocket
  const bindAbortable = async (sock: DgramSocket): Promise<boolean> => {
    if (signal?.aborted) return false
    return await new Promise<boolean>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        sock.removeListener('error', onError)
        sock.removeListener('listening', onListening)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      }
      const onError = (err: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onListening = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(true)
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(false)
      }
      sock.once('error', onError)
      sock.once('listening', onListening)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      try {
        sock.bind(0)
      } catch (err) {
        if (!settled) {
          settled = true
          cleanup()
          reject(err)
        }
      }
    })
  }
  let bound = false
  if (reused !== undefined) {
    socket = reused
    try {
      bound = socket.address().port > 0
    } catch {
      bound = false
    }
    if (!bound) {
      try {
        const ok = await bindAbortable(socket)
        if (!ok) return { reflexiveEndpoint: null, natType: 'unknown' }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ERR_SOCKET_DGRAM_NOT_RUNNING') {
          return { reflexiveEndpoint: null, natType: 'unknown', transportError: true }
        }
        throw err
      }
    }
  } else {
    socket = dgram.createSocket('udp4')
    socket.on('error', () => {}) // ICMP port-unreachables are routine here; never crash
    try {
      const ok = await bindAbortable(socket)
      if (!ok) {
        try { socket.close() } catch {}
        return { reflexiveEndpoint: null, natType: 'unknown' }
      }
    } catch (err) {
      try { socket.close() } catch {}
      throw err
    }
  }

  const nonce = randomBytes(8).toString('hex')
  const timestamp = Date.now()
  const message = Buffer.from(
    `${STUN_PROBE_DOMAIN}|${networkId}|${identity.nodeId}|${nonce}|${timestamp}${options.generation === undefined ? '' : `|${options.generation}`}`,
    'utf8',
  )
  const packet = Buffer.from(JSON.stringify({
    type: 'stun-probe',
    networkId,
    nodeId: identity.nodeId,
    publicKeyHex: identity.publicKeyHex,
    nonce,
    timestamp,
    generation: options.generation,
    signatureHex: ed25519Sign(message, identity),
  }))

  // One socket, two remote ports: the mapping comparison is only
  // meaningful because both probes share the same local endpoint.
  const slots = new Map<number, 'primary' | 'alt'>()
  const replies = new Map<'primary' | 'alt', { ip: string; port: number }>()
  let settleEarly: () => void = () => {}
  const early = new Promise<void>((resolve) => {
    settleEarly = resolve
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let aborted = false
  let finished = false
  let allReplied = false
  let transportFailed = false
  const clearTimers = (): void => {
    clearTimeout(timer)
    clearTimeout(retryTimer)
    timer = undefined
    retryTimer = undefined
  }
  let listenersDetached = false
  let onMessageRef: ((buf: Buffer, rinfo: { address: string; port: number }) => void) | null = null
  let onSocketCloseRef: (() => void) | null = null
  let onSocketErrorRef: ((err?: NodeJS.ErrnoException) => void) | null = null
  let onSignalAbortRef: (() => void) | null = null
  const detachListeners = (): void => {
    if (listenersDetached) return
    listenersDetached = true
    if (onMessageRef !== null) socket.removeListener('message', onMessageRef)
    if (onSocketCloseRef !== null) socket.removeListener('close', onSocketCloseRef)
    if (onSocketErrorRef !== null) socket.removeListener('error', onSocketErrorRef)
    if (signal !== undefined && onSignalAbortRef !== null) signal.removeEventListener('abort', onSignalAbortRef)
  }
  const abort = (): void => {
    if (finished || allReplied) return
    aborted = true
    clearTimers()
    detachListeners()
    settleEarly()
  }
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  const onMessage = (buf: Buffer, rinfo: { address: string; port: number }): void => {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(buf.toString('utf8'))
    } catch {
      return
    }
    // Dual-format reply: the gateway's `type:'stun-reply'` and the legacy
    // node shape `kind:'zr-stun-reply'` both carry (nonce, ip, port) under
    // different names; read whichever is present.
    const kind = parsed.type ?? parsed.kind
    if (kind !== 'stun-reply' && kind !== 'zr-stun-reply') return
    if (parsed.nonce !== nonce) return
    const ip = parsed.reflexiveIp ?? parsed.ip
    const port = parsed.reflexivePort ?? parsed.port
    if (typeof ip !== 'string' || ip.length === 0) return
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return
    const slot = slots.get(rinfo.port)
      ?? (parsed.serverPortRole === 'alt' ? 'alt' : parsed.serverPortRole === 'primary' ? 'primary' : undefined)
    if (!slot || replies.has(slot)) return
    replies.set(slot, { ip, port })
    if (replies.size === slots.size) {
      allReplied = true
      clearTimeout(retryTimer)
      retryTimer = undefined
      settleEarly()
    }
  }
  const onSocketClose = (): void => { transportFailed = true; abort() }
  const onSocketError = (err?: NodeJS.ErrnoException): void => {
    if (!isFatalUdpSocketErrorCode(err?.code)) return
    transportFailed = true
    abort()
  }
  const onSignalAbort = (): void => { abort() }
  onMessageRef = onMessage
  onSocketCloseRef = onSocketClose
  onSocketErrorRef = onSocketError
  onSignalAbortRef = onSignalAbort
  socket.on('message', onMessage)
  socket.on('close', onSocketClose)
  socket.on('error', onSocketError)
  if (signal !== undefined) {
    signal.addEventListener('abort', onSignalAbort, { once: true })
    if (signal.aborted) abort()
  }
  const handleSendFailure = (port: number, slot: 'primary' | 'alt'): void => {
    slots.delete(port)
    if (slot === 'alt' && replies.has('primary')) {
      settleEarly()
      return
    }
    if (slot === 'primary' || slots.size === 0) {
      transportFailed = true
      abort()
    }
  }
  const send = (port: number, slot: 'primary' | 'alt'): boolean => {
    if (aborted || finished) return false
    slots.set(port, slot)
    try {
      socket.send(packet, port, primaryHost, (err) => {
        if (!err) return
        handleSendFailure(port, slot)
      })
      return true
    } catch {
      handleSendFailure(port, slot)
      return false
    }
  }
  let retriesRemaining = 3
  const scheduleRetry = (): void => {
    if (aborted || finished || retriesRemaining <= 0 || replies.size >= slots.size) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (aborted || finished || replies.size >= slots.size) return
      retriesRemaining -= 1
      if (!replies.has('primary')) send(options.primaryPort, 'primary')
      if (aborted) return
      if (altPort > 0 && !replies.has('alt')) send(altPort, 'alt')
      if (aborted) return
      if (retriesRemaining > 0 && replies.size < slots.size) scheduleRetry()
    }, 400)
  }
  try {
    send(options.primaryPort, 'primary')
    if (altPort > 0) send(altPort, 'alt')
    if (timeoutMs >= 600) scheduleRetry()
    await Promise.race([deadline, early])
    finished = true
    clearTimers()
    const transportError = transportFailed ? { transportError: true } : {}
    const primary = replies.get('primary')
    if (aborted) {
      if (signal?.aborted || !primary) {
        return { reflexiveEndpoint: null, natType: 'unknown', ...transportError }
      }
      return { reflexiveEndpoint: formatEndpoint(primary.ip, primary.port), natType: 'unknown' }
    }
    if (!primary) return { reflexiveEndpoint: null, natType: 'unknown', ...transportError }
    const reflexiveEndpoint = formatEndpoint(primary.ip, primary.port)
    const alt = replies.get('alt')
    if (!alt) return { reflexiveEndpoint, natType: 'unknown' }
    if (primary.ip !== alt.ip) return { reflexiveEndpoint, natType: 'symmetric' }
    if (primary.port !== alt.port) {
      return { reflexiveEndpoint, natType: 'symmetric', portDelta: alt.port - primary.port }
    }
    return { reflexiveEndpoint, natType: isReflexiveIpLocal(primary.ip, options.interfaces) ? 'public' : 'cone' }
  } finally {
    finished = true
    clearTimers()
    // The reuse contract: leave the punch layer's socket exactly as we found
    // it — our listener removed, everything else untouched. The throwaway
    // path (no `socket` given) closes its own.
    detachListeners()
    if (reused === undefined) {
      try { socket.close() } catch {}
    }
  }
}

/** Sign a raw message with the node's long-term identity (64-byte sig → 128 hex). Shared with the mux's WS-relayed control envelopes. */
export function ed25519Sign(message: Buffer, identity: PeerIdentityKeyPair): string {
  const privateKey = createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(identity.publicKeyHex, 'hex').toString('base64url'),
      d: Buffer.from(identity.privateKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  })
  return sign(null, message, privateKey).toString('hex')
}

/** Verify a raw-message Ed25519 signature against a raw 32-byte public key. Never throws. */
export function ed25519Verify(message: Buffer, publicKeyHex: string, sigHex: string): boolean {
  try {
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyHex, 'hex').toString('base64url') },
      format: 'jwk',
    })
    return verify(null, message, publicKey, Buffer.from(sigHex, 'hex'))
  } catch {
    return false
  }
}

export type PunchClock = {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: PunchClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export interface DirectReadyInfo {
  mode: 'lan' | 'p2p'
  endpoint: string
  rttMs: number
  ciphers: PeerSessionCiphers
}

/** Same frame-sending seam `src/peer/arq.ts` consumes after `onDirectReady`. */
export type PunchFrameSender = (frameType: number, streamId: number, payload: Uint8Array, ack: number) => void

export type CandidateSyncMode = 'replace' | 'merge'

export interface PunchPeerInfo {
  peerNodeId: string
  peerPublicKeyHex: string
  lanEndpoints: string[]
  reflexiveEndpoint?: string | null
  localNatType?: PeerNatType | null
  peerNatType?: PeerNatType | null
  peerPortDelta?: number | null
  resetWindow?: boolean
  /**
   * Candidate sync policy when `beginPunch` updates an existing `direct` or
   * `punching` session:
   * - `'replace'` (default): full-snapshot replacement using `lanEndpoints` and
   *   the effective `reflexiveEndpoint` (still reserving space for the active
   *   `endpoint` when direct and the effective `reflexiveEndpoint`).
   * - `'merge'`: incremental addition preserving existing non-superseded
   *   candidates while still clearing/replacing `reflexiveEndpoint` when
   *   explicitly provided (including `null`).
   */
  candidateSyncMode?: CandidateSyncMode
  /**
   * When true and `beginPunch` replaces an existing `idle` session with the
   * same `peerPublicKeyHex`, preserve its previously learned working
   * `endpoint` in the rebuilt session's candidates (so ordinary UDP outages
   * can still recover on the existing mapping).
   */
  preserveLearnedEndpoint?: boolean
  /**
   * Optional bounded number of subsequent quick reprobe windows that may
   * re-arm `predictedTargets` after the initial punch window expires.
   * Cleared on `completeDirect`, `dropPeer`, `clearPredictedRetries`, or when
   * prediction eligibility is lost; `predictedTargets` is always `[]` while
   * `idle` so steady-state reprobes never spray unboundedly.
   */
  predictedRetryBudget?: number
}

function buildCappedCandidates(
  pool: readonly string[],
  reserved: readonly (string | null | undefined)[],
  limit = MAX_PUNCH_CANDIDATES,
  minIpv6 = MIN_IPV6_LAN_ENDPOINTS,
): string[] {
  const validReserved: string[] = []
  const reservedSet = new Set<string>()
  for (const ep of reserved) {
    if (typeof ep === 'string' && parseEndpoint(ep) !== null && !reservedSet.has(ep)) {
      reservedSet.add(ep)
      validReserved.push(ep)
    }
  }
  const maxOther = Math.max(0, limit - validReserved.length)
  const reservedIpv6Count = validReserved.reduce((count, ep) => count + (ep.startsWith('[') ? 1 : 0), 0)
  const remainingMinIpv6 = Math.max(0, minIpv6 - reservedIpv6Count)
  const nonReservedPool: string[] = []
  const seen = new Set<string>()
  for (const ep of pool) {
    if (typeof ep !== 'string' || parseEndpoint(ep) === null || seen.has(ep)) continue
    seen.add(ep)
    if (!reservedSet.has(ep)) {
      nonReservedPool.push(ep)
    }
  }
  const selectedOther = new Set(capDualStackEndpoints(nonReservedPool, maxOther, remainingMinIpv6))
  const result: string[] = []
  const emitted = new Set<string>()
  for (const ep of pool) {
    if (typeof ep !== 'string' || parseEndpoint(ep) === null || emitted.has(ep)) continue
    if (reservedSet.has(ep) || selectedOther.has(ep)) {
      emitted.add(ep)
      result.push(ep)
    }
  }
  for (const ep of validReserved) {
    if (result.length >= limit) break
    if (!emitted.has(ep)) {
      emitted.add(ep)
      result.push(ep)
    }
  }
  return result
}

function syncSessionCandidates(
  existing: Pick<PunchSession, 'state' | 'endpoint' | 'reflexiveEndpoint' | 'candidates'>,
  lanCandidates: readonly string[],
  nextReflexive: string | null,
  explicitReflexive: boolean,
  mode: CandidateSyncMode,
  minIpv6 = MIN_IPV6_LAN_ENDPOINTS,
): { candidates: string[]; reflexiveEndpoint: string | null } {
  const activeEndpoint =
    existing.state === 'direct' &&
    existing.endpoint !== null &&
    parseEndpoint(existing.endpoint) !== null
      ? existing.endpoint
      : null
  const previousReflexive =
    existing.reflexiveEndpoint !== null && parseEndpoint(existing.reflexiveEndpoint) !== null
      ? existing.reflexiveEndpoint
      : null
  const effectiveReflexive = explicitReflexive ? nextReflexive : previousReflexive
  const pool: string[] = []
  if (mode === 'merge') {
    const dropPreviousReflexive =
      explicitReflexive &&
      previousReflexive !== null &&
      previousReflexive !== effectiveReflexive &&
      !lanCandidates.includes(previousReflexive) &&
      previousReflexive !== activeEndpoint
    for (const ep of existing.candidates) {
      if (dropPreviousReflexive && ep === previousReflexive) continue
      pool.push(ep)
    }
  }
  for (const ep of lanCandidates) {
    pool.push(ep)
  }
  if (effectiveReflexive !== null) {
    pool.push(effectiveReflexive)
  }
  return {
    candidates: buildCappedCandidates(pool, [activeEndpoint, effectiveReflexive], MAX_PUNCH_CANDIDATES, minIpv6),
    reflexiveEndpoint: effectiveReflexive,
  }
}

function buildPredictedEndpoints(peer: PunchPeerInfo, exclude: readonly string[]): string[] {
  const localNat = peer.localNatType
  if ((localNat !== 'cone' && localNat !== 'public') || peer.peerNatType !== 'symmetric') {
    return []
  }
  if (typeof peer.reflexiveEndpoint !== 'string' || peer.reflexiveEndpoint.length === 0) {
    return []
  }
  const base = parseEndpoint(peer.reflexiveEndpoint)
  if (!base) return []
  const rawDelta = peer.peerPortDelta
  let step: number
  let forwardSteps: number
  let reverseSteps: number
  if (rawDelta === undefined) {
    // A gateway that predates port-stride observation still gets the sequential
    // fallback that symmetric NATs usually follow.
    step = 1
    forwardSteps = DEFAULT_SEQUENTIAL_FORWARD_STEPS
    reverseSteps = DEFAULT_SEQUENTIAL_REVERSE_STEPS
  } else if (rawDelta === null) {
    // An explicit "no stride observed" clears prediction instead of guessing.
    return []
  } else if (
    typeof rawDelta === 'number' &&
    Number.isSafeInteger(rawDelta) &&
    rawDelta !== 0 &&
    Math.abs(rawDelta) <= MAX_PREDICTABLE_PORT_STRIDE
  ) {
    step = rawDelta
    forwardSteps = PREDICTED_FORWARD_STEPS
    reverseSteps = PREDICTED_REVERSE_STEPS
  } else {
    // Random or implausible port allocation makes stride prediction noise.
    return []
  }
  const seen = new Set<string>(exclude)
  const predicted: string[] = []
  const addPort = (port: number): void => {
    if (predicted.length >= MAX_PREDICTED_PORTS) return
    if (!Number.isInteger(port) || port < 1 || port > 65535) return
    const ep = formatEndpoint(base.host, port)
    if (seen.has(ep)) return
    seen.add(ep)
    predicted.push(ep)
  }
  for (let i = 1; i <= forwardSteps; i += 1) {
    addPort(base.port + i * step)
  }
  for (let i = 1; i <= reverseSteps; i += 1) {
    addPort(base.port - i * step)
  }
  return predicted
}

export interface PunchRemoteInfo {
  address: string
  port: number
}

export type PunchFallbackReason = 'zero-candidates' | 'hello-timeout' | 'ack-timeout'

export interface PeerPunchOptions {
  networkId: string
  identity: PeerIdentityKeyPair
  /** Bring your own bound socket; one is created (udp4, random port) otherwise. */
  socket?: DgramSocket
  /** Optional bound IPv6 UDP socket (`null` disables IPv6 socket creation). */
  socket6?: DgramSocket | null
  /** Bind a dual-stack IPv6 socket even when an explicit IPv4 `socket` is supplied. */
  enableIpv6?: boolean
  bindHost?: string
  clock?: PunchClock
  punchIntervalMs?: number
  punchRounds?: number
  punchWindowMs?: number
  /** Silent reprobe interval from the 3rd retry on (the first two fire
   *  at 5s/15s so a dead endpoint is abandoned quickly). */
  reprobeIntervalMs?: number
  /** Initial delays (ms) for the first two silent reprobe attempts; defaults
   *  to [5000, 15000]. Tests inject smaller values. */
  reprobeInitialDelaysMs?: readonly [number, number]
  /** Optional multi-step backoff schedule (ms) for silent reprobe attempts,
   *  clamping to the last entry once exhausted. Takes precedence over
   *  reprobeInitialDelaysMs / reprobeIntervalMs when provided. */
  reprobeBackoffMs?: readonly number[]
  keepAliveMs?: number
  keepAliveLostFrames?: number
  /** Optional delay (ms) after the initial handshake PONG before firing one
   *  follow-up probe PING so 2-sample RTT promotion completes in ~300ms
   *  instead of waiting a full 5s keepalive cycle. Disabled when omitted/0. */
  fastConfirmDelayMs?: number
  /** Optional intra-cycle keepalive retry delay (ms). When > 0 (clamped below
   *  `keepAliveMs / 2`), an unanswered periodic PING reports a fast miss and
   *  sends one intra-cycle retry PING while preserving the original entry in the
   *  2-slot `pendingPings` ring. Disabled when omitted/0. */
  pingRetryDelayMs?: number
  onDirectReady?: (peerNodeId: string, info: DirectReadyInfo) => void
  onDirectEndpointChanged?: (peerNodeId: string, info: { mode: 'lan' | 'p2p'; endpoint: string }) => void
  onPunchFallback?: (
    peerNodeId: string,
    reason: PunchFallbackReason,
    meta?: { isReprobe: boolean; isIdleRevival: boolean },
  ) => void
  /** Fired once per real punch cycle started by `startPunchRounds`: the initial
   *  beginPunch, a scheduled reprobe, or an idle HELLO revival. Duplicate
   *  beginPunch calls on a live window do not start a cycle. */
  onPunchAttempt?: (peerNodeId: string) => void
  onDirectLost?: (peerNodeId: string) => void
  /** Each measured PING→PONG round trip, including the immediate handshake
   *  PING sent from `completeDirect` (T4/T5: engine RTT policy samples). */
  onRttSample?: (peerNodeId: string, rttMs: number) => void
  /** A keepalive PING stayed unanswered for a full `keepAliveMs` cycle —
   *  fires once per consecutive silent tick while a PING is outstanding. */
  onPingUnanswered?: (peerNodeId: string) => void
  interfaces?: () => NetworkInterfacesDict
  onEncryptedFrame?: (header: PeerFrameHeader, plaintext: Uint8Array, rinfo: PunchRemoteInfo) => void
  onSocketRecovered?: (family: 4 | 6) => void
}

type PunchState = 'punching' | 'direct' | 'idle'

interface PendingPing {
  payload: Uint8Array
  sentAt: number
  countsForMiss: boolean
  countedMiss: boolean
}

interface PunchSession {
  peerNodeId: string
  peerPublicKeyHex: string
  state: PunchState
  myEph: PeerEphemeralKeyPair
  nonce: string
  awaitingAck: boolean
  receivedHello: boolean
  peerEphPubHex: string | null
  derivedPair: string | null
  candidates: string[]
  predictedTargets: string[]
  /** Predicted HELLOs already sent inside the current punch round. */
  predictedSentInRound: number
  /** Bounded retry cache for predicted targets across initial quick reprobes. */
  predictedRetryTargets: string[]
  predictedRetryBudget: number
  reflexiveEndpoint: string | null
  reflexiveWindowResets: number
  endpoint: string | null
  ciphers: PeerSessionCiphers | null
  rttMs: number | null
  lastHelloSentAt: number | null
  windowExpiryTimer: unknown | null
  windowExpiresAt: number | null
  windowDeadlineAt: number | null
  helloWindowExtended: boolean
  consecutiveAckTimeoutRevivals: number
  idleReviveBlockedUntil: number
  startedFromReprobe: boolean
  startedFromIdleRevival: boolean
  // At most one delayed-coordinate hold per punch-window cycle; base deadline restored on release.
  heldForDelayedCoordinate: boolean
  windowHoldBaseExpiresAt: number | null
  pendingPings: PendingPing[]
  pingRetryTimer: unknown | null
  lastFastProbeAt: number | null
  missedPings: number
  fastConfirmPending: boolean
  reprobeAttempts: number
  lastSeen: number
  timers: Set<unknown>
  directRetryTimer: unknown | null
  frameSeq: bigint
}

/**
 * One UDP socket, many peers. See the module doc for the state machine.
 * After `onDirectReady`, hand `frameSenderFor(peerNodeId)` to an ARQ
 * session as its `sendFrame` and route `onEncryptedFrame` into
 * `handleFrame` — frames and keepalive share one monotonic AEAD
 * sequence per direction, exactly what the frame layer's replay window
 * requires.
 */
export class PeerPunchManager {
  private readonly options: PeerPunchOptions
  private readonly clock: PunchClock
  private readonly networkId: string
  private readonly identity: PeerIdentityKeyPair
  private socket: DgramSocket | null = null
  private readonly closedSockets = new WeakSet<DgramSocket>()
  private readonly ownsSocket: boolean
  private lastSocketRecoverAt: number | null = null
  private recoveringSocket = false
  private primarySocketBound = false
  private readonly primaryCooldownSlot: ReturnType<typeof createTimerSlot>
  private readonly primaryBindRetrySlot: ReturnType<typeof createTimerSlot>
  private socketRetryAttempt = 0
  private socket6: DgramSocket | null = null
  private ownsSocket6 = false
  private lastSocket6RecoverAt: number | null = null
  private recoveringSocket6 = false
  private ipv6SocketBound = false
  private readonly ipv6CooldownSlot: ReturnType<typeof createTimerSlot>
  private readonly ipv6BindRetrySlot: ReturnType<typeof createTimerSlot>
  private socket6RetryAttempt = 0
  private readonly readInterfaces: (() => NetworkInterfacesDict) | undefined
  private readonly pingRetryDelayMs: number
  private readonly sessions = new Map<string, PunchSession>()
  private lanEndpointList: string[] = []
  private lastLocalIps: string[] = []
  private closed = false
  private readonly readyPromise: Promise<void>

  constructor(options: PeerPunchOptions) {
    this.options = options
    this.networkId = requireNetworkId(options.networkId)
    this.identity = requireIdentity(options.identity)
    const knob = (value: number | undefined, fallback: number, name: string): number => {
      const resolved = value ?? fallback
      if (!Number.isInteger(resolved) || resolved < 1) throw new RangeError(`${name} must be an integer ≥ 1`)
      return resolved
    }
    knob(options.punchIntervalMs, 100, 'punchIntervalMs')
    knob(options.punchRounds, 10, 'punchRounds')
    knob(options.punchWindowMs, 1000, 'punchWindowMs')
    knob(options.reprobeIntervalMs, 60_000, 'reprobeIntervalMs')
    if (options.reprobeInitialDelaysMs !== undefined) {
      if (!Array.isArray(options.reprobeInitialDelaysMs) || options.reprobeInitialDelaysMs.length !== 2) {
        throw new RangeError('reprobeInitialDelaysMs must be a 2-tuple of integers ≥ 1')
      }
      knob(options.reprobeInitialDelaysMs[0], 5_000, 'reprobeInitialDelaysMs[0]')
      knob(options.reprobeInitialDelaysMs[1], 15_000, 'reprobeInitialDelaysMs[1]')
    }
    if (options.reprobeBackoffMs !== undefined) {
      if (!Array.isArray(options.reprobeBackoffMs) || options.reprobeBackoffMs.length === 0) {
        throw new RangeError('reprobeBackoffMs must be a non-empty array of integers ≥ 1')
      }
      for (let i = 0; i < options.reprobeBackoffMs.length; i += 1) {
        knob(options.reprobeBackoffMs[i], 5_000, `reprobeBackoffMs[${i}]`)
      }
    }
    const keepAliveMs = knob(options.keepAliveMs, 5000, 'keepAliveMs')
    knob(options.keepAliveLostFrames, 3, 'keepAliveLostFrames')
    if (options.fastConfirmDelayMs !== undefined && options.fastConfirmDelayMs !== 0) {
      knob(options.fastConfirmDelayMs, 200, 'fastConfirmDelayMs')
    }
    if (options.pingRetryDelayMs !== undefined && options.pingRetryDelayMs !== 0) {
      const rawRetry = knob(options.pingRetryDelayMs, 0, 'pingRetryDelayMs')
      const maxRetry = Math.floor((keepAliveMs - 1) / 2)
      this.pingRetryDelayMs = maxRetry >= 1 ? Math.min(rawRetry, maxRetry) : 0
    } else {
      this.pingRetryDelayMs = 0
    }
    this.clock = options.clock ?? realClock
    this.readInterfaces = options.interfaces
    this.primaryCooldownSlot = createTimerSlot(() => {
      if (this.closed || !this.recoveringSocket) return
      this.lastSocketRecoverAt = this.clock.now()
      this.createReplacementPrimarySocket()
    }, this.clock)
    this.primaryBindRetrySlot = createTimerSlot(() => {
      if (this.closed || !this.recoveringSocket) return
      this.createReplacementPrimarySocket()
    }, this.clock)
    this.ipv6CooldownSlot = createTimerSlot(() => {
      if (this.closed || !this.recoveringSocket6) return
      this.lastSocket6RecoverAt = this.clock.now()
      this.createReplacementIpv6Socket()
    }, this.clock)
    this.ipv6BindRetrySlot = createTimerSlot(() => {
      if (this.closed || !this.recoveringSocket6) return
      this.createReplacementIpv6Socket()
    }, this.clock)

    let initialPrimary: DgramSocket
    if (options.socket) {
      initialPrimary = options.socket
      this.ownsSocket = false
    } else {
      initialPrimary = dgram.createSocket('udp4')
      initialPrimary.unref?.()
      this.ownsSocket = true
    }
    this.socket = initialPrimary
    this.attachPrimarySocket(initialPrimary)

    if (options.socket6 !== undefined && options.socket6 !== null) {
      this.socket6 = options.socket6
      this.ownsSocket6 = false
    } else if (options.socket6 !== null && (options.enableIpv6 ?? this.ownsSocket)) {
      try {
        const s6 = dgram.createSocket({ type: 'udp6', ipv6Only: true })
        s6.unref?.()
        this.socket6 = s6
        this.ownsSocket6 = true
      } catch {
        this.socket6 = null
        this.ownsSocket6 = false
      }
    }

    const readyTasks: Promise<void>[] = []
    let boundPort = 0
    try {
      boundPort = initialPrimary.address().port
    } catch {
      boundPort = 0
    }
    if (boundPort > 0) {
      this.primarySocketBound = true
      tuneUdpSocketBuffers(initialPrimary)
    } else {
      readyTasks.push(new Promise<void>((resolve) => {
        let settled = false
        const settle = (): void => {
          if (settled) return
          settled = true
          initialPrimary.removeListener('listening', onListening)
          initialPrimary.removeListener('error', onError)
          resolve()
        }
        const onListening = (): void => {
          if (this.socket === initialPrimary) this.primarySocketBound = true
          try {
            tuneUdpSocketBuffers(initialPrimary)
          } finally {
            settle()
          }
        }
        const onError = (): void => {
          if (this.ownsSocket && !this.recoveringSocket && this.socket === initialPrimary) {
            this.beginPrimaryRecovery()
          }
          settle()
        }
        initialPrimary.once('listening', onListening)
        initialPrimary.once('error', onError)
        if (this.ownsSocket) {
          try {
            initialPrimary.bind({ port: 0, address: options.bindHost ?? undefined })
          } catch {
            if (!settled) {
              if (this.socket === initialPrimary) this.socket = null
              this.closeSocketOnce(initialPrimary)
              this.beginPrimaryBindRetry()
            }
            settle()
          }
        }
      }))
    }

    if (this.socket6 !== null) {
      const s6 = this.socket6
      let boundPort6 = 0
      try {
        boundPort6 = s6.address().port
      } catch {
        boundPort6 = 0
      }
      if (boundPort6 > 0) {
        this.ipv6SocketBound = true
        this.attachIpv6Socket(s6)
        tuneUdpSocketBuffers(s6)
      } else if (this.ownsSocket6) {
        readyTasks.push(new Promise<void>((resolve) => {
          const onListen = () => {
            s6.removeListener('error', onBindError)
            if (!this.closed && this.socket6 === s6) {
              this.ipv6SocketBound = true
              this.attachIpv6Socket(s6)
            }
            try {
              tuneUdpSocketBuffers(s6)
            } finally {
              resolve()
            }
          }
          const onBindError = () => {
            s6.removeListener('listening', onListen)
            if (this.socket6 === s6) {
              this.socket6 = null
              this.ownsSocket6 = false
              this.ipv6SocketBound = false
            }
            this.closeSocketOnce(s6)
            resolve()
          }
          s6.once('listening', onListen)
          s6.once('error', onBindError)
          try {
            s6.bind({ port: 0, address: '::' })
          } catch {
            onBindError()
          }
        }))
      } else {
        this.attachIpv6Socket(s6)
        readyTasks.push(new Promise<void>((resolve) => {
          const settle = (): void => {
            s6.removeListener('listening', onListening)
            s6.removeListener('error', settle)
            resolve()
          }
          const onListening = (): void => {
            if (this.socket6 === s6) this.ipv6SocketBound = true
            try {
              tuneUdpSocketBuffers(s6)
            } finally {
              settle()
            }
          }
          s6.once('listening', onListening)
          s6.once('error', settle)
        }))
      }
    }

    this.readyPromise = readyTasks.length === 0
      ? (() => { this.refreshLanEndpoints(); return Promise.resolve() })()
      : Promise.all(readyTasks).then(() => { this.refreshLanEndpoints() })
  }

  ready(): Promise<void> {
    return this.readyPromise
  }

  getPrimarySocket(): DgramSocket | null {
    if (this.closed || this.recoveringSocket || !this.primarySocketBound || this.socket === null) return null
    return this.socket
  }

  private closeSocketOnce(sock: DgramSocket | null): void {
    if (sock === null || this.closedSockets.has(sock)) return
    this.closedSockets.add(sock)
    try { sock.close() } catch {}
  }

  private attachPrimarySocket(sock: DgramSocket): void {
    // Probing dead ports earns ICMP errors on macOS/Windows; only recreate on irreversible local socket faults.
    sock.on('error', (err: NodeJS.ErrnoException) => {
      if (!isFatalUdpSocketErrorCode(err?.code)) return
      if (!this.ownsSocket || this.closed || this.recoveringSocket || this.socket !== sock) return
      this.beginPrimaryRecovery()
    })
    sock.on('message', (buf, rinfo) => this.handlePacket(buf, rinfo))
  }

  private attachIpv6Socket(sock: DgramSocket): void {
    sock.on('error', (err: NodeJS.ErrnoException) => {
      if (!isFatalUdpSocketErrorCode(err?.code)) return
      if (!this.ownsSocket6 || this.closed || this.recoveringSocket6 || this.socket6 !== sock) return
      this.beginIpv6Recovery()
    })
    sock.on('message', (buf, rinfo) => this.handlePacket(buf, rinfo))
  }

  private beginPrimaryRecovery(): void {
    if (this.closed || !this.ownsSocket || this.recoveringSocket) return
    this.clearSocketRetryTimer()
    this.recoveringSocket = true
    this.primarySocketBound = false
    const old = this.socket
    this.socket = null
    this.closeSocketOnce(old)
    this.refreshLanEndpoints()
    const now = this.clock.now()
    const remaining = this.lastSocketRecoverAt !== null
      ? SOCKET_RECOVER_COOLDOWN_MS - (now - this.lastSocketRecoverAt)
      : 0
    if (remaining > 0) {
      this.primaryCooldownSlot.schedule(remaining)
      return
    }
    this.lastSocketRecoverAt = now
    this.createReplacementPrimarySocket()
  }

  private beginPrimaryBindRetry(): void {
    if (this.closed) return
    this.primarySocketBound = false
    this.recoveringSocket = true
    this.schedulePrimaryRetry()
  }

  private createReplacementPrimarySocket(): void {
    if (this.closed) return
    let next: DgramSocket | null = null
    try {
      next = dgram.createSocket('udp4')
      next.unref?.()
    } catch {
      next = null
    }
    if (next === null) {
      this.beginPrimaryBindRetry()
      return
    }
    const sock = next
    this.socket = sock
    this.attachPrimarySocket(sock)
    let settled = false
    const fail = (): void => {
      if (settled) return
      settled = true
      sock.removeListener('listening', onListening)
      sock.removeListener('error', onBindError)
      const wasCurrent = this.socket === sock
      if (wasCurrent) this.socket = null
      this.closeSocketOnce(sock)
      if (wasCurrent) this.beginPrimaryBindRetry()
    }
    const onListening = (): void => {
      if (settled) return
      settled = true
      sock.removeListener('error', onBindError)
      if (this.closed || this.socket !== sock) {
        if (this.socket === sock) this.socket = null
        this.closeSocketOnce(sock)
        return
      }
      this.recoveringSocket = false
      this.primarySocketBound = true
      this.socketRetryAttempt = 0
      try { tuneUdpSocketBuffers(sock) } catch {}
      this.refreshLanEndpoints()
      this.reprobeSessionsAfterRecovery(4)
      try {
        this.options.onSocketRecovered?.(4)
      } catch {}
    }
    const onBindError = (): void => {
      fail()
    }
    sock.once('listening', onListening)
    sock.once('error', onBindError)
    try {
      sock.bind({ port: 0, address: this.options.bindHost ?? undefined })
    } catch {
      fail()
    }
  }

  private schedulePrimaryRetry(): void {
    if (this.closed || this.primaryCooldownSlot.isScheduled() || this.primaryBindRetrySlot.isScheduled()) return
    const delay = socketRetryDelayMs(this.socketRetryAttempt)
    this.socketRetryAttempt += 1
    this.primaryBindRetrySlot.schedule(delay)
  }

  private clearSocketRetryTimer(): void {
    this.primaryCooldownSlot.cancel()
    this.primaryBindRetrySlot.cancel()
  }

  private beginIpv6Recovery(): void {
    if (this.closed || !this.ownsSocket6 || this.recoveringSocket6) return
    this.clearSocket6RetryTimer()
    this.recoveringSocket6 = true
    this.ipv6SocketBound = false
    const old = this.socket6
    this.socket6 = null
    this.closeSocketOnce(old)
    this.refreshLanEndpoints()
    const now = this.clock.now()
    const remaining = this.lastSocket6RecoverAt !== null
      ? SOCKET_RECOVER_COOLDOWN_MS - (now - this.lastSocket6RecoverAt)
      : 0
    if (remaining > 0) {
      this.ipv6CooldownSlot.schedule(remaining)
      return
    }
    this.lastSocket6RecoverAt = now
    this.createReplacementIpv6Socket()
  }

  private beginIpv6BindRetry(): void {
    if (this.closed) return
    this.ipv6SocketBound = false
    this.recoveringSocket6 = true
    this.scheduleSocket6Retry()
  }

  private createReplacementIpv6Socket(): void {
    if (this.closed) return
    let next: DgramSocket | null = null
    try {
      next = dgram.createSocket({ type: 'udp6', ipv6Only: true })
      next.unref?.()
    } catch {
      next = null
    }
    if (next === null) {
      this.beginIpv6BindRetry()
      return
    }
    const sock = next
    this.socket6 = sock
    this.attachIpv6Socket(sock)
    let settled = false
    const fail = (): void => {
      if (settled) return
      settled = true
      sock.removeListener('listening', onListening)
      sock.removeListener('error', onBindError)
      const wasCurrent = this.socket6 === sock
      if (wasCurrent) this.socket6 = null
      this.closeSocketOnce(sock)
      if (wasCurrent) this.beginIpv6BindRetry()
    }
    const onListening = (): void => {
      if (settled) return
      settled = true
      sock.removeListener('error', onBindError)
      if (this.closed || this.socket6 !== sock) {
        if (this.socket6 === sock) this.socket6 = null
        this.closeSocketOnce(sock)
        return
      }
      this.recoveringSocket6 = false
      this.ipv6SocketBound = true
      this.socket6RetryAttempt = 0
      try { tuneUdpSocketBuffers(sock) } catch {}
      this.refreshLanEndpoints()
      this.reprobeSessionsAfterRecovery(6)
      try {
        this.options.onSocketRecovered?.(6)
      } catch {}
    }
    const onBindError = (): void => {
      fail()
    }
    sock.once('listening', onListening)
    sock.once('error', onBindError)
    try {
      sock.bind({ port: 0, address: '::' })
    } catch {
      fail()
    }
  }

  private scheduleSocket6Retry(): void {
    if (this.closed || this.ipv6CooldownSlot.isScheduled() || this.ipv6BindRetrySlot.isScheduled()) return
    const delay = socketRetryDelayMs(this.socket6RetryAttempt)
    this.socket6RetryAttempt += 1
    this.ipv6BindRetrySlot.schedule(delay)
  }

  private clearSocket6RetryTimer(): void {
    this.ipv6CooldownSlot.cancel()
    this.ipv6BindRetrySlot.cancel()
  }

  /** The primary socket moved to a new local port: sessions bound to the
   *  old transport must re-probe immediately instead of waiting for the
   *  keepalive or reprobe timers. Punching/idle sessions restart their
   *  HELLO rounds; direct sessions send an immediate encrypted PING so
   *  the peer learns the new source port and replies to it. */
  private reprobeSessionsAfterRecovery(family: 4 | 6): void {
    if (this.closed) return
    for (const session of [...this.sessions.values()]) {
      if (this.sessions.get(session.peerNodeId) !== session) continue
      if (session.state === 'direct') {
        const parsed = session.endpoint === null ? null : parseEndpoint(session.endpoint)
        if (parsed !== null && parsed.family !== family) continue
        // Preserve lastSeen so repeated local recoveries cannot mask a silent
        // peer indefinitely; only an authenticated inbound reply advances it.
        this.sendPing(session, false, false)
        continue
      }
      const usesFamily = session.candidates.some((ep) => parseEndpoint(ep)?.family === family)
      if (!usesFamily) continue
      this.clearSessionTimers(session)
      session.reprobeAttempts = 0
      session.consecutiveAckTimeoutRevivals = 0
      session.idleReviveBlockedUntil = 0
      this.startPunchRounds(session, 'initial')
    }
  }

  private boundPorts(): { port4: number; port6: number } {
    let port4 = 0
    if (!this.closed && !this.recoveringSocket && this.primarySocketBound && this.socket !== null) {
      try { port4 = this.socket.address().port } catch { port4 = 0 }
    }
    let port6 = 0
    if (!this.closed && !this.recoveringSocket6 && this.ipv6SocketBound && this.socket6 !== null) {
      try { port6 = this.socket6.address().port } catch { port6 = 0 }
    }
    return { port4, port6 }
  }

  /** This machine's non-loopback IPv4 (and routable IPv6 when bound) addresses
   *  with our bound ports. Without a prefetched snapshot it enumerates LIVE
   *  each call; a failed read keeps the cached list trimmed to currently
   *  bound address families. */
  lanEndpoints(prefetched?: NetworkInterfacesDict | null): string[] {
    this.refreshLanEndpoints(prefetched)
    return [...this.lanEndpointList]
  }

  /** Classify an endpoint (`lan` vs `p2p`) against current local interface IPs. */
  classifyEndpoint(endpoint: string, prefetched?: NetworkInterfacesDict | null): 'lan' | 'p2p' {
    const nets = prefetched !== undefined ? prefetched : this.safeReadInterfaces()
    const localIps = nets !== null ? (this.lastLocalIps = collectLocalIps(nets)) : this.lastLocalIps
    return classifyPunchEndpoint(endpoint, localIps)
  }

  /**
   * Start (or restart) the 1000ms priority punch toward a peer: fresh
   * X25519 key, fresh nonce, HELLOs to every candidate endpoint —
   * round 0 immediately, then one round per `punchIntervalMs` up to
   * `punchRounds` total. On success the window/rounds timers are
   * cancelled; on expiry `onPunchFallback` fires exactly once and the
   * silent reprobe cycle takes over.
   */
  beginPunch(peer: PunchPeerInfo): void {
    if (this.closed) return
    if (typeof peer.peerNodeId !== 'string' || !NODE_ID_PATTERN.test(peer.peerNodeId.toLowerCase())) {
      throw new TypeError('peerNodeId must be 8 hex characters')
    }
    const nodeId = peer.peerNodeId.toLowerCase()
    if (!verifySelfCertifyingNodeId(nodeId, peer.peerPublicKeyHex)) {
      throw new TypeError('peerNodeId is not the self-certifying hash of peerPublicKeyHex')
    }
    if (nodeId === this.identity.nodeId) throw new TypeError('cannot punch ourselves')
    const lanCandidates: string[] = []
    const explicitReflexive = 'reflexiveEndpoint' in peer && peer.reflexiveEndpoint !== undefined
    const nextReflexive = typeof peer.reflexiveEndpoint === 'string' && parseEndpoint(peer.reflexiveEndpoint)
      ? peer.reflexiveEndpoint
      : null
    const syncMode: CandidateSyncMode = peer.candidateSyncMode === 'merge' ? 'merge' : 'replace'
    if (Array.isArray(peer.lanEndpoints)) {
      for (const endpoint of peer.lanEndpoints) {
        if (typeof endpoint === 'string' && parseEndpoint(endpoint) && !lanCandidates.includes(endpoint)) {
          lanCandidates.push(endpoint)
        }
      }
    }
    const candidateMinIpv6 = this.candidateMinIpv6Quota()
    const existing = this.sessions.get(nodeId)
    let preservedEndpoint: string | null = null
    if (existing) {
      if (existing.state === 'direct' && existing.peerPublicKeyHex === peer.peerPublicKeyHex && existing.ciphers) {
        const synced = syncSessionCandidates(existing, lanCandidates, nextReflexive, explicitReflexive, syncMode, candidateMinIpv6)
        existing.reflexiveEndpoint = synced.reflexiveEndpoint
        existing.candidates = synced.candidates
        existing.predictedTargets = []
        existing.predictedSentInRound = 0
        existing.predictedRetryTargets = []
        existing.predictedRetryBudget = 0
        return
      }
      if (existing.state === 'punching' && existing.peerPublicKeyHex === peer.peerPublicKeyHex) {
        if (!this.isWindowLive(existing)) {
          this.onPunchWindowExpired(existing)
          const synced = syncSessionCandidates(existing, lanCandidates, nextReflexive, explicitReflexive, syncMode, candidateMinIpv6)
          existing.reflexiveEndpoint = synced.reflexiveEndpoint
          existing.candidates = synced.candidates
          const predictionPeer: PunchPeerInfo = explicitReflexive
            ? peer
            : { ...peer, reflexiveEndpoint: existing.reflexiveEndpoint }
          const nextPredicted = buildPredictedEndpoints(predictionPeer, existing.candidates)
          if (nextPredicted.length === 0) {
            existing.predictedRetryTargets = []
            existing.predictedRetryBudget = 0
          } else if (existing.predictedRetryBudget > 0) {
            existing.predictedRetryTargets = [...nextPredicted]
          }
          return
        }
        const prevCandidates = new Set(existing.candidates)
        const synced = syncSessionCandidates(existing, lanCandidates, nextReflexive, explicitReflexive, syncMode, candidateMinIpv6)
        existing.reflexiveEndpoint = synced.reflexiveEndpoint
        existing.candidates = synced.candidates
        const addedCandidates = synced.candidates.filter((ep) => !prevCandidates.has(ep))
        const prevPredicted = new Set(existing.predictedTargets)
        const predictionPeer: PunchPeerInfo = explicitReflexive
          ? peer
          : { ...peer, reflexiveEndpoint: existing.reflexiveEndpoint }
        const nextPredicted = buildPredictedEndpoints(predictionPeer, existing.candidates)
        existing.predictedTargets = nextPredicted
        if (nextPredicted.length === 0) {
          existing.predictedRetryTargets = []
          existing.predictedRetryBudget = 0
        } else if (existing.predictedRetryBudget > 0) {
          existing.predictedRetryTargets = [...nextPredicted]
        }
        const addedPredicted = nextPredicted.filter((ep) => !prevPredicted.has(ep))
        const shouldResetWindow =
          peer.resetWindow === true &&
          nextReflexive !== null &&
          existing.reflexiveWindowResets < MAX_REFLEXIVE_WINDOW_RESETS
        if (shouldResetWindow) {
          existing.reflexiveWindowResets += 1
          existing.reprobeAttempts = 0
          existing.consecutiveAckTimeoutRevivals = 0
          existing.idleReviveBlockedUntil = 0
          this.schedulePunchRounds(existing)
        } else {
          if (addedCandidates.length > 0) this.sendHellos(existing, addedCandidates)
          this.sendPredictedHellos(existing, addedPredicted)
        }
        return
      }
      if (
        peer.preserveLearnedEndpoint === true &&
        existing.peerPublicKeyHex === peer.peerPublicKeyHex &&
        existing.endpoint !== null &&
        parseEndpoint(existing.endpoint) !== null
      ) {
        preservedEndpoint = existing.endpoint
      }
      this.clearSessionTimers(existing)
      this.sessions.delete(nodeId)
    }
    const basePool = nextReflexive !== null ? [...lanCandidates, nextReflexive] : [...lanCandidates]
    if (preservedEndpoint !== null) basePool.push(preservedEndpoint)
    const candidates = buildCappedCandidates(
      basePool,
      [nextReflexive, preservedEndpoint],
      MAX_PUNCH_CANDIDATES,
      candidateMinIpv6,
    )
    const predictedTargets = buildPredictedEndpoints(peer, candidates)
    const retryBudget =
      predictedTargets.length > 0 &&
      typeof peer.predictedRetryBudget === 'number' &&
      Number.isInteger(peer.predictedRetryBudget) &&
      peer.predictedRetryBudget > 0
        ? peer.predictedRetryBudget
        : 0
    const session = this.createSession(
      nodeId,
      peer.peerPublicKeyHex,
      candidates,
      predictedTargets,
      nextReflexive,
      retryBudget,
    )
    this.startPunchRounds(session)
  }

  /**
   * Ensure an eligible zero-candidate peer remains admitted in passive `idle`
   * state so inbound signed `HELLO` packets can still revive a direct
   * handshake without starting active punch rounds or emitting a
   * `zero-candidates` fallback.
   */
  admitPassivePeer(peerNodeId: string, peerPublicKeyHex: string): void {
    if (this.closed) return
    const nodeId = peerNodeId.toLowerCase()
    if (!verifySelfCertifyingNodeId(nodeId, peerPublicKeyHex)) {
      throw new TypeError('peerNodeId is not the self-certifying hash of peerPublicKeyHex')
    }
    if (nodeId === this.identity.nodeId) throw new TypeError('cannot punch ourselves')
    const existing = this.sessions.get(nodeId)
    if (existing) {
      if (existing.state === 'idle' && existing.peerPublicKeyHex === peerPublicKeyHex) {
        return
      }
      this.clearSessionTimers(existing)
      this.sessions.delete(nodeId)
    }
    const session = this.createSession(nodeId, peerPublicKeyHex, [], [], null, 0)
    session.state = 'idle'
    session.awaitingAck = false
  }

  clearPredictedRetries(peerNodeId: string): void {
    const session = this.sessions.get(peerNodeId.toLowerCase())
    if (!session) return
    session.predictedRetryTargets = []
    session.predictedRetryBudget = 0
  }

  /**
   * Keep an actively punching session from expiring while a delayed
   * `startAfterMs` coordinate is in flight. The delayed announcement resets
   * the window when it lands, retaining the session's ephemeral key and nonce;
   * this guard only prevents the old deadline from firing during the wait.
   * Replacing the pending coordinate transfers the same bounded hold onto the
   * replacement timer. Returns true when a hold covers the new timer.
   */
  holdPunchWindowForDelayedCoordinate(
    peerNodeId: string,
    peerPublicKeyHex: string,
    reflexiveEndpoint: string | null | undefined,
    delayMs: number,
    reflexiveArrived = true,
  ): boolean {
    if (this.closed || !reflexiveArrived || !Number.isFinite(delayMs) || delayMs <= 0) return false
    if (typeof reflexiveEndpoint !== 'string' || parseEndpoint(reflexiveEndpoint) === null) return false
    const session = this.sessions.get(peerNodeId.toLowerCase())
    if (
      session === undefined ||
      session.state !== 'punching' ||
      session.peerPublicKeyHex !== peerPublicKeyHex ||
      session.windowDeadlineAt === null
    ) {
      return false
    }
    const now = this.clock.now()
    // Leave jitter grace past the delayed callback deadline, bounded per punch window.
    const holdUntil = Math.min(
      now + delayMs + DELAYED_COORDINATE_HOLD_GRACE_MS,
      session.windowDeadlineAt + MAX_PUNCH_START_AFTER_MS + DELAYED_COORDINATE_HOLD_GRACE_MS,
    )
    if (session.windowHoldBaseExpiresAt !== null) {
      if (session.windowExpiresAt === null || now >= session.windowExpiresAt) {
        this.onPunchWindowExpired(session)
        return false
      }
      if (
        session.reflexiveWindowResets >= MAX_REFLEXIVE_WINDOW_RESETS ||
        session.reflexiveEndpoint !== null
      ) {
        return false
      }
      this.armWindowExpiryAt(session, Math.max(session.windowDeadlineAt, holdUntil))
      return true
    }
    if (session.windowExpiryTimer === null || session.windowExpiresAt === null) return false
    if (now >= session.windowDeadlineAt) {
      this.onPunchWindowExpired(session)
      return false
    }
    if (
      session.reflexiveWindowResets >= MAX_REFLEXIVE_WINDOW_RESETS ||
      session.reflexiveEndpoint !== null ||
      session.heldForDelayedCoordinate
    ) {
      return false
    }
    if (session.windowExpiresAt >= holdUntil) return false
    session.windowHoldBaseExpiresAt = session.windowDeadlineAt
    session.heldForDelayedCoordinate = true
    this.armWindowExpiryAt(session, holdUntil)
    return true
  }

  releaseDelayedCoordinateHold(peerNodeId: string): void {
    if (this.closed) return
    const session = this.sessions.get(peerNodeId.toLowerCase())
    if (session === undefined || session.state !== 'punching' || session.windowHoldBaseExpiresAt === null) return
    const base = session.windowHoldBaseExpiresAt
    session.windowHoldBaseExpiresAt = null
    const now = this.clock.now()
    if (now >= base) {
      this.onPunchWindowExpired(session)
      return
    }
    this.armWindowExpiryAt(session, base)
  }

  /**
   * Entry point for every datagram on our socket — sealed frames when a
   * session has ciphers, signed JSON control packets otherwise. Public
   * so tests (and unusual socket wirings) can inject datagrams.
   */
  handlePacket(bytes: Uint8Array, rinfo: { address: string; port: number }): void {
    if (this.closed) return
    const header = decodeFrameHeader(bytes)
    if (header) {
      if (header.dstNodeId !== this.identity.nodeId || header.srcNodeId === this.identity.nodeId) return
      const session = this.sessions.get(header.srcNodeId)
      if (!session?.ciphers) return
      const opened = unpackEncryptedFrame(bytes, session.ciphers)
      if (opened) this.onOpenedFrame(session, opened.header, opened.plaintext, rinfo)
      return
    }
    this.handleControlPacket(bytes, rinfo)
  }

  /**
   * The ARQ seam for an established peer: assign the returned function
   * to a `PeerArqSession.sendFrame`. Every frame (application data and
   * this manager's keepalive alike) takes the next value of one
   * monotonic per-peer AEAD sequence, which is exactly what the frame
   * layer's replay window needs.
   */
  frameSenderFor(peerNodeId: string): PunchFrameSender {
    const nodeId = peerNodeId.toLowerCase()
    return (frameType, streamId, payload, ack) => {
      const session = this.sessions.get(nodeId)
      if (!session) throw new Error(`no punch session for ${nodeId}`)
      this.sendEncryptedTo(session, frameType, streamId, payload, ack)
    }
  }

  sessionCiphers(peerNodeId: string): PeerSessionCiphers | null {
    const session = this.sessions.get(peerNodeId.toLowerCase())
    return session?.state === 'direct' ? session.ciphers : null
  }

  sessionRttMs(peerNodeId: string): number | null {
    return this.sessions.get(peerNodeId.toLowerCase())?.rttMs ?? null
  }

  peerState(peerNodeId: string): { state: PunchState; recentRxAgeMs: number | null; activeEndpoint: string | null } | null {
    const session = this.sessions.get(peerNodeId.toLowerCase())
    if (!session) return null
    return {
      state: session.state,
      recentRxAgeMs: session.state === 'direct' ? Math.max(0, this.clock.now() - session.lastSeen) : null,
      activeEndpoint: session.state === 'direct' ? session.endpoint : null,
    }
  }

  /**
   * Send one immediate encrypted PING to an established direct peer so a local
   * interface change reaches the peer without waiting for the next keepalive
   * tick. Never advances `lastSeen` (only received authenticated frames do)
   * and never counts a missed ping. Returns false when the peer is not direct.
   */
  probeDirectPeer(peerNodeId: string): boolean {
    if (this.closed || typeof peerNodeId !== 'string') return false
    const session = this.sessions.get(peerNodeId.toLowerCase())
    if (!session || session.state !== 'direct' || !session.ciphers) return false
    // Send a standalone encrypted PING without disturbing pendingPings or the
    // active keepalive retry timer so an in-flight cycle is never prematurely
    // counted as missed while still within its retry window.
    try {
      this.sendEncryptedTo(session, PeerFrameType.PING, 0, randomBytes(8), 0)
    } catch {
      return false
    }
    return true
  }

  dropPeer(peerNodeId: string): void {
    const nodeId = peerNodeId.toLowerCase()
    const session = this.sessions.get(nodeId)
    if (session) {
      this.clearSessionTimers(session)
      session.predictedTargets = []
      session.predictedSentInRound = 0
      session.predictedRetryTargets = []
      session.predictedRetryBudget = 0
    }
    this.sessions.delete(nodeId)
  }

  /**
   * Trigger an out-of-band RTT probe PING for an already-direct peer when
   * `fastConfirmDelayMs > 0`, no PING is currently in flight, and the 5s
   * per-peer cooldown has elapsed.
   */
  triggerFastProbe(peerNodeId: string, withFollowUp = true): boolean {
    if (this.closed || typeof peerNodeId !== 'string') return false
    const fastDelay = this.options.fastConfirmDelayMs ?? 0
    if (fastDelay <= 0) return false
    const session = this.sessions.get(peerNodeId.toLowerCase())
    if (!session || session.state !== 'direct') return false
    if (session.pendingPings.length > 0 || session.fastConfirmPending) return false
    const now = this.clock.now()
    if (session.lastFastProbeAt !== null && (now - session.lastFastProbeAt) < FAST_PROBE_COOLDOWN_MS) {
      return false
    }
    session.lastFastProbeAt = now
    if (withFollowUp) {
      session.fastConfirmPending = true
      this.sendPing(session, false, false)
      return true
    }
    this.armTimer(session, () => {
      if (
        !this.isLiveDirectSession(session) ||
        session.pendingPings.length > 0 ||
        session.fastConfirmPending
      ) {
        return
      }
      this.sendPing(session, false, false)
    }, fastDelay)
    return true
  }

  private isLiveDirectSession(session: PunchSession): boolean {
    return !this.closed && this.sessions.get(session.peerNodeId) === session && session.state === 'direct'
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.primaryCooldownSlot.dispose()
    this.primaryBindRetrySlot.dispose()
    this.ipv6CooldownSlot.dispose()
    this.ipv6BindRetrySlot.dispose()
    for (const session of this.sessions.values()) this.clearSessionTimers(session)
    this.sessions.clear()
    const primary = this.socket
    this.socket = null
    this.primarySocketBound = false
    this.closeSocketOnce(primary)
    const secondary = this.socket6
    this.socket6 = null
    this.ipv6SocketBound = false
    this.closeSocketOnce(secondary)
  }

  private createSession(
    nodeId: string,
    publicKeyHex: string,
    candidates: string[],
    predictedTargets: string[],
    reflexiveEndpoint: string | null = null,
    predictedRetryBudget = 0,
  ): PunchSession {
    const session: PunchSession = {
      peerNodeId: nodeId,
      peerPublicKeyHex: publicKeyHex,
      state: 'punching',
      myEph: generateEphemeralX25519(),
      nonce: randomBytes(8).toString('hex'),
      awaitingAck: true,
      receivedHello: false,
      peerEphPubHex: null,
      derivedPair: null,
      candidates,
      predictedTargets,
      predictedSentInRound: 0,
      predictedRetryTargets: predictedRetryBudget > 0 && predictedTargets.length > 0 ? [...predictedTargets] : [],
      predictedRetryBudget: predictedRetryBudget > 0 && predictedTargets.length > 0 ? predictedRetryBudget : 0,
      reflexiveEndpoint,
      reflexiveWindowResets: 0,
      endpoint: null,
      ciphers: null,
      rttMs: null,
      lastHelloSentAt: null,
      windowExpiryTimer: null,
      windowExpiresAt: null,
      windowDeadlineAt: null,
      helloWindowExtended: false,
      consecutiveAckTimeoutRevivals: 0,
      idleReviveBlockedUntil: 0,
      startedFromReprobe: false,
      startedFromIdleRevival: false,
      heldForDelayedCoordinate: false,
      windowHoldBaseExpiresAt: null,
      pendingPings: [],
      pingRetryTimer: null,
      lastFastProbeAt: null,
      missedPings: 0,
      fastConfirmPending: false,
      reprobeAttempts: 0,
      lastSeen: this.clock.now(),
      timers: new Set(),
      directRetryTimer: null,
      frameSeq: 0n,
    }
    this.sessions.set(nodeId, session)
    return session
  }

  private armTimer(session: PunchSession, fn: () => void, ms: number): void {
    const handle = this.clock.setTimeout(() => {
      session.timers.delete(handle)
      fn()
    }, ms)
    session.timers.add(handle)
  }

  private clearSessionTimers(session: PunchSession): void {
    for (const handle of session.timers) this.clock.clearTimeout(handle)
    session.timers.clear()
    session.directRetryTimer = null
    session.pingRetryTimer = null
    session.windowExpiryTimer = null
    session.windowExpiresAt = null
    session.windowDeadlineAt = null
    session.heldForDelayedCoordinate = false
    session.windowHoldBaseExpiresAt = null
  }

  private isWindowLive(session: PunchSession): boolean {
    if (session.state !== 'punching' || session.windowExpiryTimer === null) return false
    const now = this.clock.now()
    if (session.windowHoldBaseExpiresAt !== null) {
      return session.windowExpiresAt !== null && now < session.windowExpiresAt
    }
    return session.windowDeadlineAt !== null && now < session.windowDeadlineAt
  }

  private clearPingRetryTimer(session: PunchSession): void {
    if (session.pingRetryTimer !== null) {
      this.clock.clearTimeout(session.pingRetryTimer)
      session.timers.delete(session.pingRetryTimer)
      session.pingRetryTimer = null
    }
  }

  private clearDirectRetryTimer(session: PunchSession): void {
    if (session.directRetryTimer !== null) {
      this.clock.clearTimeout(session.directRetryTimer)
      session.timers.delete(session.directRetryTimer)
      session.directRetryTimer = null
    }
  }

  private startDirectChallengeRetry(session: PunchSession, target: string): void {
    this.clearDirectRetryTimer(session)
    this.sendHellos(session, [target])
    const intervalMs = this.punchIntervalMsOrDefault()
    const maxRetries = Math.max(5, Math.min(10, this.punchRoundsOrDefault()))
    let retries = 0
    const step = (): void => {
      session.directRetryTimer = null
      if (this.closed || session.state !== 'direct' || !session.awaitingAck) return
      retries += 1
      this.sendHellos(session, [target])
      if (retries < maxRetries) {
        const handle = this.clock.setTimeout(() => {
          session.timers.delete(handle)
          step()
        }, intervalMs)
        session.directRetryTimer = handle
        session.timers.add(handle)
      }
    }
    const handle = this.clock.setTimeout(() => {
      session.timers.delete(handle)
      step()
    }, intervalMs)
    session.directRetryTimer = handle
    session.timers.add(handle)
  }

  private addCandidate(session: PunchSession, target: string): void {
    if (!parseEndpoint(target) || session.candidates.includes(target)) return
    const predIdx = session.predictedTargets.indexOf(target)
    if (predIdx >= 0) session.predictedTargets.splice(predIdx, 1)
    if (session.candidates.length >= MAX_PUNCH_CANDIDATES) {
      let evictIdx = session.candidates.findIndex(
        (ep) => ep !== session.endpoint && ep !== session.reflexiveEndpoint,
      )
      if (evictIdx < 0) evictIdx = session.candidates.findIndex((ep) => ep !== session.endpoint)
      session.candidates.splice(evictIdx >= 0 ? evictIdx : 0, 1)
    }
    session.candidates.push(target)
  }

  private safeReadInterfaces(): NetworkInterfacesDict | null {
    return safeNetworkInterfaces(this.readInterfaces)
  }

  private refreshLanEndpoints(prefetched?: NetworkInterfacesDict | null): void {
    const { port4, port6 } = this.boundPorts()
    const nets = prefetched !== undefined ? prefetched : this.safeReadInterfaces()
    if (nets === null) {
      this.filterLanEndpointsToBoundPorts(port4, port6)
      return
    }
    this.lastLocalIps = collectLocalIps(nets)
    this.lanEndpointList = collectLanEndpoints(nets, port4, port6 > 0 ? port6 : undefined)
  }

  private filterLanEndpointsToBoundPorts(port4: number, port6: number): void {
    this.lanEndpointList = this.lanEndpointList.filter((endpoint) => {
      const parsed = parseEndpoint(endpoint)
      if (parsed === null) return false
      if (parsed.family === 4) return port4 > 0 && parsed.port === port4
      return port6 > 0 && parsed.port === port6
    })
  }

  private supportsIpv6(): boolean {
    if (this.closed) return false
    return this.socket6 !== null || this.recoveringSocket6
  }

  private candidateMinIpv6Quota(): number {
    return this.supportsIpv6() ? MIN_IPV6_LAN_ENDPOINTS : 0
  }

  private socketForFamily(family: 4 | 6): DgramSocket | null {
    if (family === 6) {
      if (this.closed || this.recoveringSocket6 || !this.ipv6SocketBound || this.socket6 === null) return null
      return this.socket6
    }
    if (this.closed || this.recoveringSocket || !this.primarySocketBound || this.socket === null) return null
    return this.socket
  }

  private startPunchRounds(
    session: PunchSession,
    origin: 'initial' | 'reprobe' | 'idle-revival' = 'initial',
  ): void {
    session.state = 'punching'
    session.helloWindowExtended = false
    session.startedFromReprobe = origin === 'reprobe'
    session.startedFromIdleRevival = origin === 'idle-revival'
    if (origin === 'initial') {
      session.consecutiveAckTimeoutRevivals = 0
      session.idleReviveBlockedUntil = 0
    }
    try {
      this.options.onPunchAttempt?.(session.peerNodeId)
    } catch {
      // A listener bug must never wound the state machine.
    }
    // A new round cycle is a new key exchange: invalidate everything
    // derived from the previous ephemeral key.
    session.myEph = generateEphemeralX25519()
    session.nonce = randomBytes(8).toString('hex')
    session.awaitingAck = true
    session.receivedHello = false
    session.peerEphPubHex = null
    session.derivedPair = null
    session.ciphers = null
    session.rttMs = null
    session.reflexiveWindowResets = 0
    this.schedulePunchRounds(session)
  }

  private schedulePunchRounds(session: PunchSession): void {
    this.clearSessionTimers(session)
    session.helloWindowExtended = false
    let round = 0
    const fire = (): void => {
      if (this.closed || session.state !== 'punching') return
      session.predictedSentInRound = 0
      this.sendHellos(session)
      round += 1
      if (round < this.punchRoundsOrDefault()) this.armTimer(session, fire, this.punchIntervalMsOrDefault())
    }
    fire()
    const deadlineAt = this.clock.now() + this.punchWindowMsOrDefault()
    session.windowDeadlineAt = deadlineAt
    this.armWindowExpiryAt(session, deadlineAt)
  }

  private armWindowExpiryAt(session: PunchSession, expiresAt: number): void {
    if (session.windowExpiryTimer !== null) {
      this.clock.clearTimeout(session.windowExpiryTimer)
      session.timers.delete(session.windowExpiryTimer)
      session.windowExpiryTimer = null
      session.windowExpiresAt = null
    }
    const handle = this.clock.setTimeout(() => {
      session.timers.delete(handle)
      if (session.windowExpiryTimer === handle) {
        session.windowExpiryTimer = null
        session.windowExpiresAt = null
      }
      this.onPunchWindowExpired(session)
    }, Math.max(0, expiresAt - this.clock.now()))
    session.windowExpiryTimer = handle
    session.windowExpiresAt = expiresAt
    session.timers.add(handle)
  }

  private punchIntervalMsOrDefault(): number {
    return this.options.punchIntervalMs ?? 100
  }

  private punchRoundsOrDefault(): number {
    return this.options.punchRounds ?? 10
  }

  private punchWindowMsOrDefault(): number {
    return this.options.punchWindowMs ?? 1000
  }

  private reprobeIntervalMsOrDefault(): number {
    return this.options.reprobeIntervalMs ?? 60_000
  }

  private keepAliveMsOrDefault(): number {
    return this.options.keepAliveMs ?? 5000
  }

  private keepAliveLostFramesOrDefault(): number {
    return this.options.keepAliveLostFrames ?? 3
  }

  private onPunchWindowExpired(session: PunchSession): void {
    if (this.closed || session.state !== 'punching') return
    const isReprobe = session.startedFromReprobe
    const isIdleRevival = session.startedFromIdleRevival
    session.state = 'idle'
    session.predictedTargets = []
    session.predictedSentInRound = 0
    this.clearSessionTimers(session)
    const reason: PunchFallbackReason = session.candidates.length === 0
      ? 'zero-candidates'
      : session.receivedHello
        ? 'ack-timeout'
        : 'hello-timeout'
    if (reason === 'ack-timeout' && isIdleRevival) {
      session.consecutiveAckTimeoutRevivals += 1
      const cooldownIdx = Math.min(session.consecutiveAckTimeoutRevivals, IDLE_REVIVAL_COOLDOWN_MS.length - 1)
      const cooldownMs = IDLE_REVIVAL_COOLDOWN_MS[cooldownIdx]!
      session.idleReviveBlockedUntil = cooldownMs > 0 ? this.clock.now() + cooldownMs : 0
    }
    this.options.onPunchFallback?.(session.peerNodeId, reason, { isReprobe, isIdleRevival })
    this.scheduleReprobe(session)
  }

  private scheduleReprobe(session: PunchSession): void {
    if (this.closed) return
    session.reprobeAttempts += 1
    let delay: number
    const backoff = this.options.reprobeBackoffMs
    if (backoff !== undefined && backoff.length > 0) {
      delay = backoff[Math.min(session.reprobeAttempts - 1, backoff.length - 1)]!
    } else if (
      this.options.reprobeInitialDelaysMs !== undefined ||
      this.options.reprobeIntervalMs !== undefined
    ) {
      const [firstDelayMs, secondDelayMs] = this.options.reprobeInitialDelaysMs ?? [5_000, 15_000]
      delay = session.reprobeAttempts === 1 ? firstDelayMs
        : session.reprobeAttempts === 2 ? secondDelayMs
        : this.reprobeIntervalMsOrDefault()
    } else {
      delay = DEFAULT_REPROBE_BACKOFF_MS[Math.min(session.reprobeAttempts - 1, DEFAULT_REPROBE_BACKOFF_MS.length - 1)]!
    }
    this.armTimer(session, () => {
      if (this.closed || session.state !== 'idle') return
      if (session.predictedRetryBudget > 0 && session.predictedRetryTargets.length > 0) {
        session.predictedRetryBudget -= 1
        session.predictedTargets = session.predictedRetryTargets.filter((ep) => !session.candidates.includes(ep))
        if (session.predictedRetryBudget === 0) {
          session.predictedRetryTargets = []
        }
      }
      this.startPunchRounds(session, 'reprobe')
    }, delay)
  }

  private startKeepalive(session: PunchSession): void {
    // The loss deadline is `lastSeen + keepAliveMs * keepAliveLostFrames`,
    // decoupled from the 5s PING tick. One timer armed on the REMAINING budget;
    // valid receives advance `lastSeen` without touching any timer, and a fire
    // that lands early (a receive moved the deadline forward) re-arms itself on
    // the new remaining budget instead of waiting for the next tick.
    const lostAfterMs = this.keepAliveMsOrDefault() * this.keepAliveLostFramesOrDefault()
    const onLossDeadline = (): void => {
      if (this.closed || session.state !== 'direct') return
      const silentFor = this.clock.now() - session.lastSeen
      if (silentFor < lostAfterMs) {
        this.armTimer(session, onLossDeadline, lostAfterMs - silentFor)
        return
      }
      session.state = 'idle'
      session.predictedTargets = []
      session.predictedSentInRound = 0
      this.clearPingRetryTimer(session)
      session.pendingPings.length = 0
      this.options.onDirectLost?.(session.peerNodeId)
      if (this.sessions.get(session.peerNodeId) === session && session.state === 'idle') {
        this.scheduleReprobe(session)
      }
    }
    const initialRemaining = session.lastSeen + lostAfterMs - this.clock.now()
    this.armTimer(session, onLossDeadline, Math.max(1, initialRemaining))
    const tick = (): void => {
      if (!this.isLiveDirectSession(session)) return
      this.sendPing(session, true, false)
      if (!this.isLiveDirectSession(session)) return
      this.armTimer(session, tick, this.keepAliveMsOrDefault())
    }
    this.armTimer(session, tick, this.keepAliveMsOrDefault())
  }

  private recordMissedPing(session: PunchSession): void {
    session.missedPings += 1
    try {
      this.options.onPingUnanswered?.(session.peerNodeId)
    } catch {
      // A listener bug must never wound the state machine.
    }
  }

  private armPingRetry(session: PunchSession, entry: PendingPing, retryStage: number): void {
    this.clearPingRetryTimer(session)
    if (!this.isLiveDirectSession(session) || this.pingRetryDelayMs <= 0) return
    const handle = this.clock.setTimeout(() => {
      session.timers.delete(handle)
      session.pingRetryTimer = null
      if (!this.isLiveDirectSession(session)) return
      if (!session.pendingPings.includes(entry) || entry.countedMiss) return
      entry.countedMiss = true
      this.recordMissedPing(session)
      if (retryStage >= 1) return
      if (!this.isLiveDirectSession(session)) return
      this.sendPing(session, true, true, retryStage + 1)
    }, this.pingRetryDelayMs)
    session.pingRetryTimer = handle
    session.timers.add(handle)
  }

  /**
   * Fire one keepalive PING with a fresh random payload. When `preservePrevious`
   * is false (e.g. a new periodic tick), any uncounted `countsForMiss` entry
   * from the previous cycle counts once and the 2-slot ring is cleared so stale
   * PONGs from superseded cycles never match. Intra-cycle retries preserve the
   * prior slot (capping at 2 entries) so delayed valid PONGs still sample RTT.
   */
  private sendPing(session: PunchSession, countsForMiss = true, preservePrevious = false, retryStage = 0): void {
    if (countsForMiss) session.fastConfirmPending = false
    this.clearPingRetryTimer(session)
    if (!preservePrevious) {
      const hasUncountedMiss = session.pendingPings.some((p) => p.countsForMiss && !p.countedMiss)
      if (hasUncountedMiss) {
        this.recordMissedPing(session)
        if (!this.isLiveDirectSession(session)) return
      }
      session.pendingPings.length = 0
    } else if (session.pendingPings.length >= 2) {
      session.pendingPings.shift()
    }
    const entry: PendingPing = {
      payload: randomBytes(8),
      sentAt: this.clock.now(),
      countsForMiss,
      countedMiss: false,
    }
    session.pendingPings.push(entry)
    try {
      this.sendEncryptedTo(session, PeerFrameType.PING, 0, entry.payload, 0)
    } catch {
      // Socket closing or transient datagram failure — the loss deadline handles lost links cleanly.
    }
    if (countsForMiss && this.pingRetryDelayMs > 0) {
      this.armPingRetry(session, entry, retryStage)
    }
  }

  private sendHellos(session: PunchSession, endpoints?: readonly string[]): void {
    if (endpoints !== undefined) {
      this.sendHelloPackets(session, endpoints)
      return
    }
    const predicted = session.state === 'punching' ? session.predictedTargets : []
    const targets = predicted.length > 0 ? [...session.candidates, ...predicted] : session.candidates
    session.predictedSentInRound += this.sendHelloPackets(session, targets, predicted)
  }

  private sendPredictedHellos(session: PunchSession, targets: readonly string[]): void {
    if (targets.length === 0) return
    const remaining = Math.max(0, MAX_PREDICTED_PORTS - session.predictedSentInRound)
    if (remaining === 0) return
    const batch = targets.slice(0, remaining)
    session.predictedSentInRound += this.sendHelloPackets(session, batch, batch)
  }

  private sendHelloPackets(
    session: PunchSession,
    endpoints: readonly string[],
    predictedTargets: readonly string[] = [],
  ): number {
    const predicted = predictedTargets.length > 0 ? new Set(predictedTargets) : null
    const timestamp = this.clock.now()
    session.lastHelloSentAt = timestamp
    const packet = buildPeerHandshakeEnvelope({
      kind: 'hello',
      networkId: this.networkId,
      identity: this.identity,
      selfEphPubHex: session.myEph.publicKeyHex,
      peerNodeId: session.peerNodeId,
      peerEphPubHex: null,
      nonce: session.nonce,
      timestamp,
    })
    let predictedSent = 0
    for (const endpoint of endpoints) {
      const parsed = parseEndpoint(endpoint)
      if (!parsed) continue
      const targetSocket = this.socketForFamily(parsed.family)
      if (!targetSocket) continue
      try {
        targetSocket.send(packet, parsed.port, parsed.host)
        if (predicted?.has(endpoint)) predictedSent += 1
      } catch (err) {
        this.handleSocketSendFailure(targetSocket, err)
      }
    }
    return predictedSent
  }

  private sendHelloAck(
    session: PunchSession,
    echoNonce: string,
    initiatorEphPubHex: string,
    rinfo: { address: string; port: number },
  ): void {
    const packet = buildPeerHandshakeEnvelope({
      kind: 'ack',
      networkId: this.networkId,
      identity: this.identity,
      selfEphPubHex: session.myEph.publicKeyHex,
      peerNodeId: session.peerNodeId,
      peerEphPubHex: initiatorEphPubHex,
      nonce: echoNonce,
      timestamp: this.clock.now(),
    })
    const targetSocket = this.socketForFamily(isIP(rinfo.address) === 6 ? 6 : 4)
    if (!targetSocket) return
    try {
      targetSocket.send(packet, rinfo.port, rinfo.address)
    } catch (err) {
      this.handleSocketSendFailure(targetSocket, err)
    }
  }

  private handleSocketSendFailure(sock: DgramSocket, err: unknown): void {
    if (this.closed) return
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') return
    if (sock === this.socket && this.ownsSocket && !this.recoveringSocket) {
      this.beginPrimaryRecovery()
    } else if (sock === this.socket6 && this.ownsSocket6 && !this.recoveringSocket6) {
      this.beginIpv6Recovery()
    }
  }

  private handleControlPacket(bytes: Uint8Array, rinfo: { address: string; port: number }): void {
    // UDP 与 WS 共用同一份信封契约解析。UDP 传 timeWindowMs=0——
    // 用户裁定本路径不新增时间窗（timestamp 只进签名，不做新鲜度检查）。
    const parsed = parsePeerHandshakeEnvelope(bytes, {
      networkId: this.networkId,
      selfNodeId: this.identity.nodeId,
      nowMs: this.clock.now(),
      timeWindowMs: 0,
    })
    if (!parsed) return
    if (parsed.kind === 'hello') this.onHello(parsed, rinfo)
    else this.onHelloAck(parsed, rinfo)
  }

  private onHello(parsed: ParsedPeerHandshakeEnvelope, rinfo: { address: string; port: number }): void {
    // Admission comes exclusively from beginPunch (gateway announcement + TOFU).
    const session = this.sessions.get(parsed.nodeId)
    if (!session || session.peerPublicKeyHex !== parsed.publicKeyHex) return
    const now = this.clock.now()
    // A peer can recover just before our scheduled reprobe. Give this exchange
    // its own window now, so the old timer cannot rotate our key/nonce before
    // the reply arrives. Admission still requires the ACK to our fresh nonce.
    if (session.state === 'idle') {
      if (now < session.idleReviveBlockedUntil) {
        return
      }
      this.clearSessionTimers(session)
      this.startPunchRounds(session, 'idle-revival')
    } else if (
      session.state === 'punching' &&
      !session.helloWindowExtended &&
      session.windowDeadlineAt !== null &&
      session.windowDeadlineAt < now + HELLO_WINDOW_EXTENSION_MS
    ) {
      session.helloWindowExtended = true
      session.windowDeadlineAt = now + HELLO_WINDOW_EXTENSION_MS
      if (session.windowHoldBaseExpiresAt !== null) {
        session.windowHoldBaseExpiresAt = Math.max(session.windowHoldBaseExpiresAt, session.windowDeadlineAt)
        this.armWindowExpiryAt(session, Math.max(session.windowExpiresAt ?? 0, session.windowDeadlineAt))
      } else {
        this.armWindowExpiryAt(session, session.windowDeadlineAt)
      }
    }
    // After startPunchRounds: that reset clears the flag for the new round, and
    // this HELLO is exactly the evidence a revived window must keep, so a
    // missing ACK classifies as ack-timeout rather than hello-timeout.
    session.receivedHello = true
    this.sendHelloAck(session, parsed.nonce, parsed.ephPubHex, rinfo)
    const target = formatEndpoint(rinfo.address, rinfo.port)
    this.addCandidate(session, target)
    // A signed HELLO can be recorded forever. Never adopt its key or endpoint:
    // ask the live identity to sign our fresh nonce instead. Keep the local DH
    // key stable so simultaneous handshakes converge.
    if (session.peerEphPubHex !== parsed.ephPubHex || !session.ciphers) {
      if (!session.awaitingAck) {
        session.nonce = randomBytes(8).toString('hex')
        session.awaitingAck = true
      }
      if (session.state === 'direct') {
        this.startDirectChallengeRetry(session, target)
      } else {
        this.sendHellos(session, [target])
      }
    }
  }

  private onHelloAck(parsed: ParsedPeerHandshakeEnvelope, rinfo: { address: string; port: number }): void {
    const session = this.sessions.get(parsed.nodeId)
    // Key pinning: the ack must come from the identity we set out to reach.
    if (!session || session.peerPublicKeyHex !== parsed.publicKeyHex) return
    // The echoed nonce binds this ack to OUR current round; stale rounds die here.
    if (!session.awaitingAck || parsed.nonce !== session.nonce) return
    if (parsed.peerEphPubHex !== session.myEph.publicKeyHex) return
    if (typeof session.lastHelloSentAt === 'number') {
      session.rttMs = Math.max(0, this.clock.now() - session.lastHelloSentAt)
    }
    if (!this.integratePeerEphemeral(session, parsed.ephPubHex, rinfo)) return
    session.awaitingAck = false
    this.clearDirectRetryTimer(session)
    // completeDirect (reached via integratePeerEphemeral above) sends the
    // one immediate PING — nothing more here or a handshake emits two.
  }

  /**
   * Adopt a peer ephemeral key and (re)derive the session ciphers. The
   * working endpoint is refreshed on every call; derivation happens
   * only when the ephemeral key is actually new, and `derivedPair`
   * keeps the direct-ready callback to one shot per key pair — hot
   * upgrades (a fresh reprobe from the peer) still fire again.
   */
  private integratePeerEphemeral(
    session: PunchSession,
    peerEphPubHex: string,
    rinfo: { address: string; port: number },
  ): boolean {
    if (session.peerEphPubHex !== peerEphPubHex || session.ciphers === null) {
      let ciphers: PeerSessionCiphers
      try {
        ciphers = derivePeerSessionCiphers({
          networkId: this.networkId,
          myNodeId: this.identity.nodeId,
          peerNodeId: session.peerNodeId,
          myEphPrivateKeyHex: session.myEph.privateKeyHex,
          myEphPublicKeyHex: session.myEph.publicKeyHex,
          peerEphPublicKeyHex: peerEphPubHex,
        })
      } catch {
        // Even a signed public key can be low-order/invalid. Preserve live state.
        return false
      }
      session.peerEphPubHex = peerEphPubHex
      session.ciphers = ciphers
    }
    const prevEndpoint = session.endpoint
    const nextEndpoint = formatEndpoint(rinfo.address, rinfo.port)
    session.endpoint = nextEndpoint
    this.clearDirectRetryTimer(session)
    const pairKey = `${session.myEph.publicKeyHex}|${peerEphPubHex}`
    if (session.state === 'direct' && session.derivedPair === pairKey) {
      if (prevEndpoint !== nextEndpoint) {
        this.notifyDirectEndpointChanged(session, nextEndpoint)
      }
      return true
    }
    session.derivedPair = pairKey
    this.completeDirect(session, session.ciphers)
    return true
  }

  private notifyDirectEndpointChanged(session: PunchSession, endpoint: string): void {
    const mode = this.classifyEndpoint(endpoint)
    try {
      this.options.onDirectEndpointChanged?.(session.peerNodeId, { mode, endpoint })
    } catch {
      // A listener bug must never wound the state machine.
    }
  }

  private completeDirect(session: PunchSession, ciphers: PeerSessionCiphers): void {
    session.state = 'direct'
    session.predictedTargets = []
    session.predictedSentInRound = 0
    session.predictedRetryTargets = []
    session.predictedRetryBudget = 0
    session.lastSeen = this.clock.now()
    // New direct epoch: the silent-reprobe backoff restarts at 5s and a
    // stale outstanding PING from a previous epoch is forgotten (otherwise
    // the first keepalive would count a bogus miss).
    session.reprobeAttempts = 0
    session.consecutiveAckTimeoutRevivals = 0
    session.idleReviveBlockedUntil = 0
    session.pendingPings.length = 0
    session.missedPings = 0
    session.lastFastProbeAt = null
    this.clearSessionTimers(session)
    this.startKeepalive(session)
    const endpoint = session.endpoint ?? ''
    this.options.onDirectReady?.(session.peerNodeId, {
      mode: this.classifyEndpoint(endpoint),
      endpoint,
      rttMs: session.rttMs ?? 0,
      ciphers,
    })
    // Both directions complete here (initiator via onHelloAck, responder
    // via onOpenedFrame) — ONE immediate encrypted PING measures the
    // session RTT inside the first round trip, no keepalive wait (T4).
    // Does not count toward missedPings if lost in the cipher derivation race.
    const fastDelay = this.options.fastConfirmDelayMs ?? 0
    session.fastConfirmPending = fastDelay > 0
    this.sendPing(session, false, false)
    if (fastDelay > 0) {
      const initialPing = session.pendingPings[0]
      // If the immediate PING above arrived at the responder before our HELLO-ACK
      // (cipher-derivation race), retry once at +fastDelay while the original
      // handshake PING is still outstanding and fastConfirmPending is unconsumed.
      this.armTimer(session, () => {
        if (
          !this.isLiveDirectSession(session) ||
          !session.fastConfirmPending ||
          !initialPing ||
          !session.pendingPings.includes(initialPing)
        ) {
          return
        }
        this.sendPing(session, false, true)
      }, fastDelay)
    }
  }

  private onOpenedFrame(
    session: PunchSession,
    header: PeerFrameHeader,
    plaintext: Uint8Array,
    rinfo: { address: string; port: number },
  ): void {
    session.lastSeen = this.clock.now()
    const prevEndpoint = session.endpoint
    const nextEndpoint = formatEndpoint(rinfo.address, rinfo.port)
    session.endpoint = nextEndpoint
    if (session.state !== 'direct' && session.ciphers && session.peerEphPubHex) {
      session.derivedPair = `${session.myEph.publicKeyHex}|${session.peerEphPubHex}`
      this.completeDirect(session, session.ciphers)
    } else if (session.state === 'direct' && prevEndpoint !== nextEndpoint) {
      this.notifyDirectEndpointChanged(session, nextEndpoint)
    }
    if (header.frameType === PeerFrameType.PING) {
      if (session.state === 'direct') {
        try {
          this.sendEncryptedTo(session, PeerFrameType.PONG, 0, Buffer.from(plaintext), 0)
        } catch {
        }
      }
      return
    }
    if (header.frameType === PeerFrameType.PONG) {
      // Only a PONG echoing one of OUR in-flight PING payloads counts as a
      // sample — a late PONG from a previous cycle (or a duplicate) is ignored
      // silently: it neither clears pendingPings nor feeds the RTT estimator.
      let matched: PendingPing | undefined
      for (let i = session.pendingPings.length - 1; i >= 0; i--) {
        const candidate = session.pendingPings[i]
        if (
          plaintext.length === candidate.payload.length &&
          plaintext.every((byte, index) => byte === candidate.payload[index])
        ) {
          matched = candidate
          break
        }
      }
      if (matched) {
        session.rttMs = Math.max(0, this.clock.now() - matched.sentAt)
        session.pendingPings.length = 0
        this.clearPingRetryTimer(session)
        session.missedPings = 0
        try {
          this.options.onRttSample?.(session.peerNodeId, session.rttMs)
        } catch {
          // A listener bug must never wound the state machine.
        }
        if (session.fastConfirmPending) {
          session.fastConfirmPending = false
          const fastDelay = this.options.fastConfirmDelayMs ?? 0
          if (fastDelay > 0 && this.isLiveDirectSession(session)) {
            this.armTimer(session, () => {
              if (!this.isLiveDirectSession(session) || session.pendingPings.length > 0) return
              this.sendPing(session, false, false)
            }, fastDelay)
          }
        }
      }
      return
    }
    this.options.onEncryptedFrame?.(header, plaintext, rinfo)
  }

  private sendEncryptedTo(
    session: PunchSession,
    frameType: number,
    streamId: number,
    payload: Uint8Array,
    ack: number,
  ): void {
    if (this.closed) throw new Error('punch manager closed')
    if (!session.ciphers) throw new Error(`no established session for ${session.peerNodeId}`)
    const endpoint = session.endpoint
    if (!endpoint) throw new Error(`no known endpoint for ${session.peerNodeId}`)
    const parsed = parseEndpoint(endpoint)
    if (!parsed) throw new Error(`malformed endpoint ${endpoint}`)
    const seq = session.frameSeq++
    const frame = packEncryptedFrame(
      {
        frameType,
        srcNodeId: this.identity.nodeId,
        dstNodeId: session.peerNodeId,
        streamId,
        seq,
        ack,
      },
      payload,
      session.ciphers,
    )
    const targetSocket = this.socketForFamily(parsed.family)
    if (!targetSocket) return
    try {
      targetSocket.send(frame, parsed.port, parsed.host)
    } catch (err) {
      this.handleSocketSendFailure(targetSocket, err)
    }
  }
}

const UDP_SOCKET_BUFFER_CANDIDATES = [4 * 1024 * 1024, 2 * 1024 * 1024, 1024 * 1024, 512 * 1024]

function tuneUdpSocketBuffers(socket: DgramSocket): void {
  const s = socket as DgramSocket & {
    setRecvBufferSize?: (size: number) => void
    setSendBufferSize?: (size: number) => void
  }
  if (typeof s.setRecvBufferSize === 'function') {
    for (const size of UDP_SOCKET_BUFFER_CANDIDATES) {
      try {
        s.setRecvBufferSize(size)
        break
      } catch {
      }
    }
  }
  if (typeof s.setSendBufferSize === 'function') {
    for (const size of UDP_SOCKET_BUFFER_CANDIDATES) {
      try {
        s.setSendBufferSize(size)
        break
      } catch {
      }
    }
  }
}

export function collectLocalIps(
  interfaces: Record<string, ReadonlyArray<LanInterfaceInfo> | undefined>,
): string[] {
  const ips: string[] = []
  for (const [name, list] of Object.entries(interfaces)) {
    if (isExcludedVirtualInterface(name)) continue
    for (const entry of list ?? []) {
      if ((isIPv4Family(entry.family) || isIPv6Family(entry.family)) && !entry.internal) {
        ips.push(entry.address)
      }
    }
  }
  return ips
}
