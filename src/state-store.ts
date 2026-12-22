import { randomBytes } from 'node:crypto'
import { chmodSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { normalizeServerUrl } from './client-pairing.js'
import { atomicWriteFile, atomicWriteFileSync, renameWithRetry, renameWithRetrySync } from './fs-atomic.js'
import { generatePeerIdentity, verifySelfCertifyingNodeId } from './peer/crypto.js'
import type { TelemetryDailyCounters } from './telemetry/schema.js'
import { isPlainObject } from './plain-object.js'

export const STATE_FILE_NAME = 'zen-remote-state.json'

export const LEGACY_SERVER_ID_FILE = 'zen-remote-server.json'

export const LEGACY_SHARES_FILE = 'zen-remote-shares.json'

export const MAX_PAIRED_SERVERS = 8

/** The 8-hex short server id shape (`randomBytes(4).toString('hex')`). */
const SERVER_ID_PATTERN = /^[0-9a-f]{8}$/

/** A 32-byte key in 64 lowercase hex chars — the Ed25519 identity keys'
 * persisted shape. */
const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/
const RELAY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
const TELEMETRY_SALT_PATTERN = /^[0-9a-f]{16,128}$/
const TELEMETRY_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export interface PersistedShareRow {
  sharedAt: number
  lastActivityAt: number
}

export interface PairedServerRecord {
  id: string
  serverUrl: string
  /** The device pairing token — sensitive, 0600 on disk, NEVER echoed into
   * any state response that leaves the process. */
  token: string
  /** The server's 8-hex id as of the last completed handshake; unset until
   * the first one succeeds. */
  serverId?: string
  serverName?: string
  deviceId?: string
  deviceName?: string
  /** When the pairing was first added (epoch ms) — decides the merged
   * sidebar order and the -1/-2 numbering of duplicate display names. */
  createdAt: number
}

/** This node's long-term peer-network identity: a self-certifying
 * Ed25519 key pair whose 8-hex `nodeId` is `sha256(publicKey)` truncated —
 * anyone who sees the pair can verify the binding with one hash. The
 * `privateKeyHex` seed is the most sensitive material in the whole state
 * file; the 0600 mode is not optional. */
export interface PeerIdentityRecord {
  publicKeyHex: string
  privateKeyHex: string
  nodeId: string
  createdAt: number
}

/** This node's peer-network membership: where the gateway lives,
 * how to re-join, which nodes this machine disabled, and the peer cap the
 * gateway announced. Written by the join flow; absent until joined. */
export interface PeerNetworkRecord {
  /** The `zr-net(s)://…` invite this machine joined through, kept for
   * display/re-join; the join key fragment inside it is sensitive. */
  inviteUri?: string
  /** The gateway's WebSocket endpoint. */
  gatewayWsUrl: string
  /** The gateway's HTTP origin. */
  gatewayHttpOrigin: string
  networkId: string
  joinKey?: string
  disabledNodes?: string[]
  /** Optional manually pinned relay edge ID; absent/undefined means automatic RTT selection. */
  preferredRelayId?: string
  /** The peer cap the gateway announced (`maxPeersFromGateway`); the local
   * `maxServers` config decides whether it wins outright or only lowers. */
  maxPeersFromGateway?: number
  /** The direct-path RTT cap the gateway announced (welcome / network-updated,
   * integer 0..10000, 0 = uncapped). The engine resolves the effective cap as
   * `peerDirectMaxRttMsFromGateway ?? options.directMaxRttMs?.() ?? 300` —
   * the gateway's word wins whenever it has spoken (T4 peer-network-switch). */
  peerDirectMaxRttMsFromGateway?: number
  /** Whether the gateway has ever admitted this device into the network
   * (`welcome` with authorized/paused/mismatch). Drives `auth.reconnect` and
   * distinguishes initial join refusals from post-admission revocations. */
  everAdmitted?: boolean
  joinedAt: number
}

/** Non-credential banner persisted when the gateway revokes an already-
 * admitted device (cleared when dismissed or on next join). */
export interface PeerRevokedNotice {
  deviceName: string
  gatewayHost: string
  networkId: string
  reason: string
  revokedAt: number
}

/** One TOFU-anchored peer public key: the first public key this
 * machine ever saw for `nodeId`, pinned on first sight. A later key for the
 * same id is a `key-mismatch` — only an explicit user re-pin moves it. */
export interface PinnedPeerKey {
  publicKeyHex: string
  firstSeenAt: number
  updatedAt: number
}

export interface PairingOAuthRecord {
  gateway: string
  token: string
  expiresAt: number
  /** Long-lived OAuth refresh token (43-char base64url OPAQUE). Older
   * gateways never issue one; its absence degrades cleanly to the historic
   * single-token persistence mode. */
  refreshToken?: string
  /** Absolute epoch ms at which the refresh token idles out at the gateway. */
  refreshExpiresAt?: number
  /** Gateway grant/family id (16-64 hex), stable across token rotations. */
  grantId?: string
  /** Local write generation: every rotation that persists new credentials
   * increments it so storage sync and stale writers can spot a newer write. */
  generation?: number
}

export interface ZenRemoteStateFile {
  version: 1
  serverId?: string
  sessions?: Record<string, PersistedShareRow>
  servers?: PairedServerRecord[]
  /** The peer halves' three blocks — identity, network membership,
   * TOFU anchors. `version` stays 1: readers of the older layout see a file
   * whose fields they ignore, and the write belt below preserves fields it
   * does not understand. */
  peerIdentity?: PeerIdentityRecord
  peerNetwork?: PeerNetworkRecord
  peerRevokedNotice?: PeerRevokedNotice
  pinnedPeers?: Record<string, PinnedPeerKey>
  pairingOAuth?: PairingOAuthRecord
  telemetrySalt?: string
  telemetryPrompted?: boolean
  telemetryOptOut?: boolean
  telemetryLastHeartbeatDay?: string
  telemetryDailyCounters?: TelemetryDailyCounters
  telemetryTransitionDay?: string
  telemetryLastTransitionKey?: string
  telemetryTransitionFlushes?: number
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isLegalServerId(value: unknown): value is string {
  return typeof value === 'string' && SERVER_ID_PATTERN.test(value)
}

// Row-level validity is each consumer's business for the OLDER fields (the
// share table validates rows, listPairedServers validates records); the peer
// blocks get read-time validators here because they carry KEY MATERIAL: a
// hostile or half-written block must degrade to absent, never load.

/** A persisted identity is reusable only if its binding verifies: the nodeId
 * must be the hash of the key — the whole PKI of the peer network, one line.
 * A hand-edited or corrupted identity regenerates instead of loading. */
function isLegalPeerIdentity(value: unknown): value is PeerIdentityRecord {
  if (!isPlainObject(value)) return false
  const { publicKeyHex, privateKeyHex, nodeId, createdAt } = value
  return (
    typeof publicKeyHex === 'string' && KEY_HEX_PATTERN.test(publicKeyHex)
    && typeof privateKeyHex === 'string' && KEY_HEX_PATTERN.test(privateKeyHex)
    && isLegalServerId(nodeId)
    && isFiniteNumber(createdAt)
    && verifySelfCertifyingNodeId(nodeId, publicKeyHex)
  )
}

function normalizePeerNetwork(value: unknown): PeerNetworkRecord | undefined {
  if (!isPlainObject(value)) return undefined
  const { gatewayWsUrl, gatewayHttpOrigin, networkId, joinedAt } = value
  if (typeof gatewayWsUrl !== 'string' || gatewayWsUrl === '') return undefined
  if (typeof gatewayHttpOrigin !== 'string' || gatewayHttpOrigin === '') return undefined
  if (typeof networkId !== 'string' || networkId === '') return undefined
  if (!isFiniteNumber(joinedAt)) return undefined
  const record: PeerNetworkRecord = { gatewayWsUrl, gatewayHttpOrigin, networkId, joinedAt }
  if (typeof value.inviteUri === 'string' && value.inviteUri !== '') record.inviteUri = value.inviteUri
  if (typeof value.joinKey === 'string' && value.joinKey !== '') record.joinKey = value.joinKey
  if (Array.isArray(value.disabledNodes)) {
    record.disabledNodes = value.disabledNodes.filter(
      (node): node is string => typeof node === 'string' && SERVER_ID_PATTERN.test(node),
    )
  }
  if (typeof value.preferredRelayId === 'string' && RELAY_ID_PATTERN.test(value.preferredRelayId)) {
    record.preferredRelayId = value.preferredRelayId
  }
  if (
    isFiniteNumber(value.maxPeersFromGateway)
    && Number.isInteger(value.maxPeersFromGateway)
    && value.maxPeersFromGateway >= 1
  ) {
    record.maxPeersFromGateway = value.maxPeersFromGateway
  }
  if (
    isFiniteNumber(value.peerDirectMaxRttMsFromGateway)
    && Number.isInteger(value.peerDirectMaxRttMsFromGateway)
    && value.peerDirectMaxRttMsFromGateway >= 0
    && value.peerDirectMaxRttMsFromGateway <= 10_000
  ) {
    record.peerDirectMaxRttMsFromGateway = value.peerDirectMaxRttMsFromGateway
  }
  if (value.everAdmitted === true) {
    record.everAdmitted = true
  }
  return record
}

function normalizePeerRevokedNotice(value: unknown): PeerRevokedNotice | undefined {
  if (!isPlainObject(value)) return undefined
  const { deviceName, gatewayHost, networkId, reason, revokedAt } = value
  if (typeof deviceName !== 'string' || deviceName.trim() === '') return undefined
  if (typeof gatewayHost !== 'string') return undefined
  if (typeof networkId !== 'string') return undefined
  if (typeof reason !== 'string') return undefined
  if (!isFiniteNumber(revokedAt)) return undefined
  return {
    deviceName: deviceName.trim(),
    gatewayHost,
    networkId,
    reason,
    revokedAt,
  }
}

function normalizePinnedPeers(value: unknown): Record<string, PinnedPeerKey> | undefined {
  if (!isPlainObject(value)) return undefined
  const out: Record<string, PinnedPeerKey> = Object.create(null)
  for (const [nodeId, entry] of Object.entries(value)) {
    if (!SERVER_ID_PATTERN.test(nodeId) || !isPlainObject(entry)) continue
    const { publicKeyHex, firstSeenAt, updatedAt } = entry
    if (typeof publicKeyHex !== 'string' || !KEY_HEX_PATTERN.test(publicKeyHex)) continue
    if (!isFiniteNumber(firstSeenAt) || !isFiniteNumber(updatedAt)) continue
    out[nodeId] = { publicKeyHex, firstSeenAt, updatedAt }
  }
  return out
}

const PAIRING_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const PAIRING_GRANT_ID_PATTERN = /^[0-9a-fA-F]{16,64}$/

function normalizePairingOAuth(value: unknown): PairingOAuthRecord | undefined {
  if (!isPlainObject(value)) return undefined
  const { gateway, token, expiresAt } = value
  if (typeof gateway !== 'string' || typeof token !== 'string' || !PAIRING_TOKEN_PATTERN.test(token)) return undefined
  if (!isFiniteNumber(expiresAt) || expiresAt <= 0) return undefined
  try {
    const parsed = new URL(gateway)
    const loopback = parsed.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)
    if ((parsed.protocol !== 'https:' && !loopback) || parsed.origin !== gateway) return undefined
  } catch {
    return undefined
  }
  const record: PairingOAuthRecord = { gateway, token, expiresAt }
  if (typeof value.refreshToken === 'string' && PAIRING_TOKEN_PATTERN.test(value.refreshToken)) {
    record.refreshToken = value.refreshToken
  }
  if (isFiniteNumber(value.refreshExpiresAt) && value.refreshExpiresAt >= 0) {
    record.refreshExpiresAt = value.refreshExpiresAt
  }
  if (typeof value.grantId === 'string' && PAIRING_GRANT_ID_PATTERN.test(value.grantId)) {
    record.grantId = value.grantId
  }
  if (typeof value.generation === 'number' && Number.isInteger(value.generation) && value.generation >= 0) {
    record.generation = value.generation
  }
  return record
}

function clampTelemetryCounter(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(999, Math.max(0, Math.trunc(value)))
}

function normalizeTelemetryDailyCounters(value: unknown): TelemetryDailyCounters | undefined {
  if (!isPlainObject(value)) return undefined
  return {
    mobileVisits: clampTelemetryCounter(value.mobileVisits),
    shareImageExports: clampTelemetryCounter(value.shareImageExports),
    remoteUploads: clampTelemetryCounter(value.remoteUploads),
    pushesSent: clampTelemetryCounter(value.pushesSent),
    cliSetupRuns: clampTelemetryCounter(value.cliSetupRuns),
    cliStatusRuns: clampTelemetryCounter(value.cliStatusRuns),
  }
}

/**
 * Read and parse the state file, propagating storage failures. A missing
 * file (ENOENT) is the normal first run and reads as empty; a DAMAGED file
 * quarantines exactly like {@link readStateFile}; but a file that EXISTS and
 * cannot be READ (stripped mode, foreign owner, ...) THROWS: a read
 * error read as "no state" makes writers mint identities and rename them
 * over data they never saw.
 */
function parseStateFileRaw(raw: string): { state: ZenRemoteStateFile; corrupt: boolean } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  if (isPlainObject(parsed) && parsed.version === 1) {
    const state: ZenRemoteStateFile = { version: 1 }
    if (isLegalServerId(parsed.serverId)) state.serverId = parsed.serverId
    // Row-level validity is each consumer's business (share-store validates
    // rows, listPairedServers validates records) — a legal container with a
    // bad field just drops the field here. The peer blocks are the
    // exception: they carry key material, so a bad one drops at read time.
    if (isPlainObject(parsed.sessions)) state.sessions = parsed.sessions as Record<string, PersistedShareRow>
    if (Array.isArray(parsed.servers)) state.servers = parsed.servers as PairedServerRecord[]
    if (isLegalPeerIdentity(parsed.peerIdentity)) state.peerIdentity = parsed.peerIdentity
    const peerNetwork = normalizePeerNetwork(parsed.peerNetwork)
    if (peerNetwork !== undefined) state.peerNetwork = peerNetwork
    const peerRevokedNotice = normalizePeerRevokedNotice(parsed.peerRevokedNotice)
    if (peerRevokedNotice !== undefined) state.peerRevokedNotice = peerRevokedNotice
    const pinnedPeers = normalizePinnedPeers(parsed.pinnedPeers)
    if (pinnedPeers !== undefined) state.pinnedPeers = pinnedPeers
    const pairingOAuth = normalizePairingOAuth(parsed.pairingOAuth)
    if (pairingOAuth !== undefined) state.pairingOAuth = pairingOAuth
    if (typeof parsed.telemetrySalt === 'string' && TELEMETRY_SALT_PATTERN.test(parsed.telemetrySalt)) {
      state.telemetrySalt = parsed.telemetrySalt
    }
    if (typeof parsed.telemetryPrompted === 'boolean') {
      state.telemetryPrompted = parsed.telemetryPrompted
    }
    if (typeof parsed.telemetryOptOut === 'boolean') {
      state.telemetryOptOut = parsed.telemetryOptOut
    }
    if (typeof parsed.telemetryLastHeartbeatDay === 'string' && TELEMETRY_DAY_PATTERN.test(parsed.telemetryLastHeartbeatDay)) {
      state.telemetryLastHeartbeatDay = parsed.telemetryLastHeartbeatDay
    }
    const telemetryCounters = normalizeTelemetryDailyCounters(parsed.telemetryDailyCounters)
    if (telemetryCounters !== undefined) {
      state.telemetryDailyCounters = telemetryCounters
    }
    if (typeof parsed.telemetryTransitionDay === 'string' && TELEMETRY_DAY_PATTERN.test(parsed.telemetryTransitionDay)) {
      state.telemetryTransitionDay = parsed.telemetryTransitionDay
    }
    if (typeof parsed.telemetryLastTransitionKey === 'string' && parsed.telemetryLastTransitionKey.length > 0 && parsed.telemetryLastTransitionKey.length <= 200) {
      state.telemetryLastTransitionKey = parsed.telemetryLastTransitionKey
    }
    if (typeof parsed.telemetryTransitionFlushes === 'number' && Number.isInteger(parsed.telemetryTransitionFlushes) && parsed.telemetryTransitionFlushes >= 0) {
      state.telemetryTransitionFlushes = parsed.telemetryTransitionFlushes
    }
    return { state, corrupt: false }
  }
  // Not a legal version:1 container. Salvage a bare legal serverId (the
  // identity is the one thing a shape-less state file can still be carrying);
  // anything else gets quarantined with its content preserved.
  if (isPlainObject(parsed) && isLegalServerId(parsed.serverId)) {
    return { state: { version: 1, serverId: parsed.serverId }, corrupt: false }
  }
  return { state: { version: 1 }, corrupt: true }
}

function readStateFileStrict(filePath: string): ZenRemoteStateFile {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { version: 1 }
    throw error
  }
  const { state, corrupt } = parseStateFileRaw(raw)
  if (corrupt) {
    try {
      renameWithRetrySync(filePath, `${filePath}.corrupt-${Date.now()}`)
    } catch {
    }
  }
  return state
}

async function readStateFileStrictAsync(filePath: string): Promise<ZenRemoteStateFile> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { version: 1 }
    throw error
  }
  const { state, corrupt } = parseStateFileRaw(raw)
  if (corrupt) {
    try {
      await renameWithRetry(filePath, `${filePath}.corrupt-${Date.now()}`)
    } catch {
    }
  }
  return state
}

/**
 * The tolerant read most callers want: identical to {@link readStateFileStrict}
 * except that storage failures degrade to an empty state too. Never throws —
 * a damaged or unreadable file degrades, never a dead plugin. Writers use the
 * strict variant instead: overwriting a file they could not read is how
 * state silently disappears.
 */
export function readStateFile(filePath: string): ZenRemoteStateFile {
  try {
    return readStateFileStrict(filePath)
  } catch {
    return { version: 1 }
  }
}

/**
 * Repair an EXISTING state file's mode to 0600 in place. The 0600 is
 * not optional — pairing tokens and the peer private seed live in this file —
 * but a file restored from a backup or copied by a sync tool can arrive
 * group/world-readable, and the identity-reuse path performs no write that
 * would re-tighten it. A chmod that cannot be done (foreign owner, exotic
 * filesystem) THROWS: the caller must not proceed as if the file were absent,
 * and silently keeping a wide mode is a silent loss of the file's only
 * protection. Files already no wider than 0600 are left untouched.
 *
 * Platform boundary: this is a POSIX promise. Windows' chmodSync only moves
 * the read-only attribute and cannot express 0600; there the call is a
 * harmless near-no-op, NOT an ACL claim, and no Windows-specific behavior is
 * pretended.
 */
function repairStateFilePermissions(filePath: string): void {
  let mode: number
  try {
    mode = statSync(filePath).mode
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
    throw error
  }
  if ((mode & 0o077) !== 0) chmodSync(filePath, 0o600)
}

/**
 * The one write door: read the CURRENT file, let `updater` produce the next
 * state from it, then atomically replace the file (tmp at 0600, mandatory
 * chmod, rename). Belt AND braces: the braces are the updaters in this module
 * spreading `current` explicitly; the belt is the merge below — an updater
 * that names only the field it owns must never erase the top-level fields it
 * did not name (the partial-updater shape caught in the MS-phase1 review). A
 * field the updater explicitly sets to `undefined` still goes away, so
 * removal stays expressible. The result is normalized to the known
 * top-level fields (identity, table, list, and the peer blocks) before it
 * reaches disk. The read is the STRICT one: an existing file that
 * cannot be read makes the write throw, never rename a fresh state over
 * data the writer never saw. Throws on I/O failure; callers
 * decide what that means (share-store records it, loadServerId degrades, the
 * migration helpers swallow it).
 */
function buildStateFilePayload(
  current: ZenRemoteStateFile,
  updater: (current: ZenRemoteStateFile) => ZenRemoteStateFile,
): string {
  const next = updater(current)
  const safe: ZenRemoteStateFile = isPlainObject(next) ? (next as ZenRemoteStateFile) : { version: 1 }
  const merged = { ...current, ...safe, version: 1 as const }
  const out: ZenRemoteStateFile = { version: 1 }
  if (isLegalServerId(merged.serverId)) out.serverId = merged.serverId
  if (isPlainObject(merged.sessions)) out.sessions = merged.sessions
  if (Array.isArray(merged.servers)) out.servers = merged.servers
  // The peer blocks: write-time passthrough (the read path is the
  // validator), so the three-in-one belt covers them exactly like the rest.
  if (merged.peerIdentity !== undefined) out.peerIdentity = merged.peerIdentity
  if (merged.peerNetwork !== undefined) out.peerNetwork = merged.peerNetwork
  if (merged.peerRevokedNotice !== undefined) out.peerRevokedNotice = merged.peerRevokedNotice
  if (merged.pinnedPeers !== undefined) out.pinnedPeers = merged.pinnedPeers
  if (merged.pairingOAuth !== undefined) out.pairingOAuth = merged.pairingOAuth
  if (typeof merged.telemetrySalt === 'string' && TELEMETRY_SALT_PATTERN.test(merged.telemetrySalt)) {
    out.telemetrySalt = merged.telemetrySalt
  }
  if (typeof merged.telemetryPrompted === 'boolean') {
    out.telemetryPrompted = merged.telemetryPrompted
  }
  if (typeof merged.telemetryOptOut === 'boolean') {
    out.telemetryOptOut = merged.telemetryOptOut
  }
  if (typeof merged.telemetryLastHeartbeatDay === 'string' && TELEMETRY_DAY_PATTERN.test(merged.telemetryLastHeartbeatDay)) {
    out.telemetryLastHeartbeatDay = merged.telemetryLastHeartbeatDay
  }
  const normalizedCounters = normalizeTelemetryDailyCounters(merged.telemetryDailyCounters)
  if (normalizedCounters !== undefined) {
    out.telemetryDailyCounters = normalizedCounters
  }
  if (typeof merged.telemetryTransitionDay === 'string' && TELEMETRY_DAY_PATTERN.test(merged.telemetryTransitionDay)) {
    out.telemetryTransitionDay = merged.telemetryTransitionDay
  }
  if (typeof merged.telemetryLastTransitionKey === 'string' && merged.telemetryLastTransitionKey.length > 0 && merged.telemetryLastTransitionKey.length <= 200) {
    out.telemetryLastTransitionKey = merged.telemetryLastTransitionKey
  }
  if (typeof merged.telemetryTransitionFlushes === 'number' && Number.isInteger(merged.telemetryTransitionFlushes) && merged.telemetryTransitionFlushes >= 0) {
    out.telemetryTransitionFlushes = merged.telemetryTransitionFlushes
  }
  return JSON.stringify(out)
}

export function writeStateFile(filePath: string, updater: (current: ZenRemoteStateFile) => ZenRemoteStateFile): void {
  const current = readStateFileStrict(filePath)
  const payload = buildStateFilePayload(current, updater)
  atomicWriteFileSync(filePath, payload, {
    mode: 0o600,
    fsync: true,
    strictChmod: true,
    fallbackDirectWrite: false,
  })
}

const stateWriteQueues = new Map<string, Promise<void>>()

/**
 * Async variant of {@link writeStateFile} serialized per target path so
 * concurrent state updates never interleave read-modify-write cycles while
 * keeping the Node.js event loop non-blocking.
 */
export function writeStateFileAsync(
  filePath: string,
  updater: (current: ZenRemoteStateFile) => ZenRemoteStateFile,
): Promise<void> {
  const prev = stateWriteQueues.get(filePath) ?? Promise.resolve()
  const run = prev
    .catch(() => {})
    .then(async () => {
      const current = await readStateFileStrictAsync(filePath)
      const payload = buildStateFilePayload(current, updater)
      await atomicWriteFile(filePath, payload, {
        mode: 0o600,
        fsync: true,
        strictChmod: true,
        fallbackDirectWrite: false,
      })
    })
  const tail = run.catch(() => {})
  stateWriteQueues.set(filePath, tail)
  void tail.finally(() => {
    if (stateWriteQueues.get(filePath) === tail) {
      stateWriteQueues.delete(filePath)
    }
  })
  return run
}

/**
 * Wait for all queued async state file writes (for one file or all files) to
 * settle.
 */
export async function flushStateFileWrites(filePath?: string): Promise<void> {
  if (filePath !== undefined) {
    const pending = stateWriteQueues.get(filePath)
    if (pending !== undefined) await pending
    return
  }
  while (stateWriteQueues.size > 0) {
    await Promise.all([...stateWriteQueues.values()])
  }
}

/**
 * Move a legacy `zen-remote-server.json` identity into the state file — but
 * only when the state file has no legal identity of its own yet. The legacy
 * file is deleted only after the write succeeded; a failed write leaves both
 * files alone so the next start can try again. Never throws.
 */
export function ensureServerIdMigrated(stateFile: string): void {
  try {
    const state = readStateFile(stateFile)
    if (state.serverId !== undefined) return
    const legacyFile = join(dirname(stateFile), LEGACY_SERVER_ID_FILE)
    let legacyId: string | undefined
    try {
      const parsed: unknown = JSON.parse(readFileSync(legacyFile, 'utf8'))
      const id = (parsed as { serverId?: unknown } | null)?.serverId
      if (typeof id === 'string' && SERVER_ID_PATTERN.test(id)) legacyId = id
    } catch {
      return
    }
    if (legacyId === undefined) return
    writeStateFile(stateFile, (current) => ({ ...current, version: 1, serverId: legacyId }))
    try {
      unlinkSync(legacyFile)
    } catch {
    }
  } catch {
  }
}

/** Share-store's row validity, mirrored here so migrated rows load cleanly. */
const MAX_ID_LENGTH = 200

/**
 * Move a legacy `zen-remote-shares.json` table into the state file — but only
 * when the state file carries no sessions yet. Legal rows only; the legacy
 * file is deleted only after the write succeeded. Never throws.
 */
export function ensureSharesMigrated(stateFile: string): void {
  try {
    const state = readStateFile(stateFile)
    if (state.sessions !== undefined) return
    const legacyFile = join(dirname(stateFile), LEGACY_SHARES_FILE)
    let rows: Record<string, PersistedShareRow> | undefined
    try {
      const parsed: unknown = JSON.parse(readFileSync(legacyFile, 'utf8'))
      if (isPlainObject(parsed) && parsed.version === 1 && isPlainObject(parsed.sessions)) {
        const out: Record<string, PersistedShareRow> = Object.create(null)
        for (const [id, value] of Object.entries(parsed.sessions)) {
          if (typeof id !== 'string' || id === '' || id.length > MAX_ID_LENGTH || !isPlainObject(value)) continue
          const { sharedAt, lastActivityAt } = value
          if (!isFiniteNumber(sharedAt) || !isFiniteNumber(lastActivityAt)) continue
          out[id] = { sharedAt, lastActivityAt }
        }
        rows = out
      }
    } catch {
      return
    }
    if (rows === undefined) return
    writeStateFile(stateFile, (current) => ({ ...current, version: 1, sessions: rows }))
    try {
      unlinkSync(legacyFile)
    } catch {
    }
  } catch {
  }
}

function newPairedServerRecord(serverUrl: string, token: string, now?: number, deviceId?: string, deviceName?: string): PairedServerRecord {
  return {
    id: randomBytes(4).toString('hex'),
    serverUrl,
    token,
    createdAt: now ?? Date.now(),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(deviceName !== undefined ? { deviceName } : {}),
  }
}

function normalizeRecord(value: unknown): PairedServerRecord | undefined {
  if (!isPlainObject(value)) return undefined
  const { id, serverUrl, token, createdAt } = value
  if (typeof id !== 'string' || id === '' || id.length > 64) return undefined
  if (typeof serverUrl !== 'string' || serverUrl === '') return undefined
  if (typeof token !== 'string') return undefined
  if (!isFiniteNumber(createdAt)) return undefined
  const record: PairedServerRecord = { id, serverUrl, token, createdAt }
  if (isLegalServerId(value.serverId)) record.serverId = value.serverId
  if (typeof value.serverName === 'string' && value.serverName !== '') record.serverName = value.serverName
  if (typeof value.deviceId === 'string' && value.deviceId !== '') record.deviceId = value.deviceId
  if (typeof value.deviceName === 'string' && value.deviceName !== '') record.deviceName = value.deviceName
  return record
}

/**
 * The paired-servers list, in file (pairing) order, as validated copies.
 * Invalid rows are skipped — one hostile record must not hide the rest.
 */
export function listPairedServers(filePath: string): PairedServerRecord[] {
  const state = readStateFile(filePath)
  if (!Array.isArray(state.servers)) return []
  const records: PairedServerRecord[] = []
  for (const value of state.servers) {
    const record = normalizeRecord(value)
    if (record !== undefined) records.push(record)
  }
  return records
}

export type UpsertPairingResult =
  | { ok: true; record: PairedServerRecord; replaced: boolean }
  | { ok: false; code: 'invalid-url' | 'limit-reached' }

/**
 * Add or re-pair one server. A NEW address appends (refused past the
 * effective cap — `input.maxServers` when it is a legal positive integer,
 * {@link MAX_PAIRED_SERVERS} otherwise; the pool passes its live
 * configured cap here); an EXISTING address updates in place — same
 * entry id, same position, same `createdAt`, fresh token and device fields —
 * which is why the cap never blocks a re-pair.
 */
export function upsertPairedServer(
  filePath: string,
  input: { serverUrl: string; token: string; deviceId?: string; deviceName?: string; now?: number; maxServers?: number },
): UpsertPairingResult {
  const normalized = normalizeServerUrl(input.serverUrl)
  if (!normalized.ok) return { ok: false, code: 'invalid-url' }
  const deviceId = typeof input.deviceId === 'string' && input.deviceId !== '' ? input.deviceId : undefined
  const deviceName = typeof input.deviceName === 'string' && input.deviceName !== '' ? input.deviceName : undefined
  const token = typeof input.token === 'string' ? input.token : ''
  const cap = typeof input.maxServers === 'number' && Number.isInteger(input.maxServers) && input.maxServers >= 1
    ? input.maxServers
    : MAX_PAIRED_SERVERS
  const records = listPairedServers(filePath)
  const existingIndex = records.findIndex((record) => record.serverUrl === normalized.url)
  if (existingIndex !== -1) {
    const updated: PairedServerRecord = {
      ...records[existingIndex],
      token,
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(deviceName !== undefined ? { deviceName } : {}),
    }
    const nextServers = [...records]
    nextServers[existingIndex] = updated
    writeStateFile(filePath, (current) => ({ ...current, version: 1, servers: nextServers }))
    return { ok: true, record: updated, replaced: true }
  }
  if (records.length >= cap) return { ok: false, code: 'limit-reached' }
  const created = newPairedServerRecord(normalized.url, token, input.now, deviceId, deviceName)
  writeStateFile(filePath, (current) => ({ ...current, version: 1, servers: [...records, created] }))
  return { ok: true, record: created, replaced: false }
}

/**
 * Fold one completed handshake into the record: `serverId`, `serverName` and
 * (when the server speaks it) `deviceName`. The second dedupe layer lives
 * here too: a DIFFERENT entry already carrying the same `serverId` is a stale
 * duplicate (the same server re-paired under a new address) — it is removed
 * from the list and reported in `removedEntryIds`, the handshaking entry
 * kept. A non-8-hex `serverId` is not recorded and dedupes nothing.
 */
export function recordServerHandshake(
  filePath: string,
  entryId: string,
  handshake: { serverId: string; serverName: string; deviceName?: string },
): { removedEntryIds: string[] } {
  if (!isLegalServerId(handshake.serverId)) return { removedEntryIds: [] }
  const records = listPairedServers(filePath)
  if (!records.some((record) => record.id === entryId)) return { removedEntryIds: [] }
  const removed: string[] = []
  const nextServers: PairedServerRecord[] = []
  for (const record of records) {
    if (record.id === entryId) {
      nextServers.push({
        ...record,
        serverId: handshake.serverId,
        ...(typeof handshake.serverName === 'string' && handshake.serverName !== '' ? { serverName: handshake.serverName } : {}),
        ...(typeof handshake.deviceName === 'string' && handshake.deviceName !== '' ? { deviceName: handshake.deviceName } : {}),
      })
      continue
    }
    if (record.serverId === handshake.serverId) {
      removed.push(record.id)
      continue
    }
    nextServers.push(record)
  }
  writeStateFile(filePath, (current) => ({ ...current, version: 1, servers: nextServers }))
  return { removedEntryIds: removed }
}

export function removePairedServer(filePath: string, entryId: string): boolean {
  const records = listPairedServers(filePath)
  const next = records.filter((record) => record.id !== entryId)
  if (next.length === records.length) return false
  writeStateFile(filePath, (current) => ({ ...current, version: 1, servers: next }))
  return true
}

export function clearPairedServers(filePath: string): number {
  const records = listPairedServers(filePath)
  if (records.length === 0) return 0
  writeStateFile(filePath, (current) => ({ ...current, version: 1, servers: [] }))
  return records.length
}

/**
 * The third migration: the pre-multi-server row carried exactly one server's
 * address and pairing token. When the state file has no paired servers yet,
 * they become `servers[0]`; the address must pass the claim route's
 * normalizer and the token must be a non-empty string, or nothing is written.
 * Runs at most once in practice — a non-empty list is never re-migrated.
 */
export function migrateLegacyClientIntoServers(
  filePath: string,
  legacyClient: { serverUrl?: unknown; deviceToken?: unknown },
): void {
  if (listPairedServers(filePath).length > 0) return
  const serverUrl = typeof legacyClient?.serverUrl === 'string' ? legacyClient.serverUrl : undefined
  const token = typeof legacyClient?.deviceToken === 'string' ? legacyClient.deviceToken : undefined
  if (serverUrl === undefined || token === undefined || token.trim() === '') return
  const normalized = normalizeServerUrl(serverUrl)
  if (!normalized.ok) return
  writeStateFile(filePath, (current) => ({ ...current, version: 1, servers: [newPairedServerRecord(normalized.url, token)] }))
}

export function ensureStateMigrated(home: string, legacyClient?: { serverUrl?: unknown; deviceToken?: unknown }): void {
  const stateFile = join(home, STATE_FILE_NAME)
  ensureServerIdMigrated(stateFile)
  ensureSharesMigrated(stateFile)
  if (legacyClient !== undefined) {
    try {
      migrateLegacyClientIntoServers(stateFile, legacyClient)
    } catch {
    }
  }
}

/** What {@link ensurePeerIdentity} answers: the identity's three fields plus
 * the server id this machine keeps for the RELAY half (which predates the
 * peer network and is deliberately independent of it). */
export interface PeerIdentityWithServerId {
  publicKeyHex: string
  privateKeyHex: string
  nodeId: string
  /** The relay half's identity: an already-paired machine's old 8-hex id,
   * or — on a machine that never had one — the nodeId itself. */
  serverId: string
}

/**
 * This node's long-term peer identity, created on first use and reused
 * forever after. A stored identity is reused only when it is still
 * LEGAL — the self-certifying binding (`nodeId === sha256(publicKey)` head)
 * must verify, so a corrupted or hostile file regenerates instead of loading.
 *
 * The relay half's `serverId` is NOT replaced by the nodeId: a machine that
 * already carries one keeps it (an upgrade that silently re-identified a
 * paired server would orphan every sub-client's pairing). Only a machine
 * with no `serverId` at all adopts the `nodeId` as one — same 8-hex shape,
 * one less identifier to mint.
 *
 * Writes are atomic and 0600 through {@link writeStateFile}; the belt keeps
 * the share table and the paired list intact.
 *
 * The pure-reuse path below performs NO write, so a wide mode on an
 * already-valid identity file would never be touched again — the mode is
 * checked and repaired to 0600 BEFORE reading, and a failed repair (or an
 * unreadable file, via the strict read) throws here. It must never be read
 * as "no identity": that would mint a fresh private key and rename it over
 * the old one.
 */
export function ensurePeerIdentity(filePath: string, now?: number): PeerIdentityWithServerId {
  repairStateFilePermissions(filePath)
  const current = readStateFileStrict(filePath)
  const existing = current.peerIdentity
  const identity: PeerIdentityRecord = existing !== undefined
    ? { ...existing }
    : { ...generatePeerIdentity(), createdAt: now ?? Date.now() }
  if (existing === undefined || current.serverId === undefined) {
    writeStateFile(filePath, (fresh) => ({
      ...fresh,
      version: 1,
      peerIdentity: identity,
      ...(fresh.serverId === undefined ? { serverId: identity.nodeId } : {}),
    }))
  }
  return {
    publicKeyHex: identity.publicKeyHex,
    privateKeyHex: identity.privateKeyHex,
    nodeId: identity.nodeId,
    serverId: current.serverId ?? identity.nodeId,
  }
}

export function readPeerNetwork(filePath: string): PeerNetworkRecord | undefined {
  return readStateFile(filePath).peerNetwork
}

/**
 * Write (or clear, with `undefined`) the peer-network membership. The input
 * is the wiring's own validated record; the READ path is what validates, so
 * a hostile file degrades to "not joined" without touching the write door's
 * passthrough contract.
 */
export function writePeerNetwork(filePath: string, net: PeerNetworkRecord | undefined): void {
  writeStateFile(filePath, (current) => ({ ...current, version: 1, peerNetwork: net }))
}

export function readPeerRevokedNotice(filePath: string): PeerRevokedNotice | undefined {
  return readStateFile(filePath).peerRevokedNotice
}

export function writePeerRevokedNotice(filePath: string, notice: PeerRevokedNotice | undefined): void {
  writeStateFile(filePath, (current) => ({ ...current, version: 1, peerRevokedNotice: notice }))
}

/**
 * Toggle one node id on `peerNetwork.disabledNodes` — the per-machine
 * "never dial this node" list. Idempotent both ways; without a network
 * record there is nothing to toggle, so it is a silent no-op (an
 * un-joined machine disables nobody).
 */
export function setPeerNodeDisabled(filePath: string, nodeId: string, disabled: boolean): void {
  if (!isLegalServerId(nodeId)) return
  writeStateFile(filePath, (current) => {
    const net = current.peerNetwork
    if (net === undefined) return current
    const set = new Set(net.disabledNodes ?? [])
    if (disabled) set.add(nodeId)
    else set.delete(nodeId)
    return { ...current, version: 1, peerNetwork: { ...net, disabledNodes: [...set] } }
  })
}

/**
 * Persist or clear (`null`) the user's manually selected relay edge ID for the
 * active peer network. Absent / `null` restores automatic RTT selection.
 */
export function setPeerPreferredRelay(filePath: string, relayId: string | null): void {
  if (relayId !== null && !RELAY_ID_PATTERN.test(relayId)) return
  writeStateFile(filePath, (current) => {
    const net = current.peerNetwork
    if (net === undefined) return current
    if (relayId === null) {
      const { preferredRelayId: _removed, ...rest } = net
      return { ...current, version: 1, peerNetwork: rest }
    }
    return { ...current, version: 1, peerNetwork: { ...net, preferredRelayId: relayId } }
  })
}

export type VerifyOrPinPeerKeyResult =
  | { ok: true; status: 'pinned-new' | 'matched' }
  | { ok: false; code: 'invalid-self-cert' | 'key-mismatch'; expectedPublicKeyHex?: string }

export function readPairingOAuth(filePath: string): PairingOAuthRecord | undefined {
  return readStateFile(filePath).pairingOAuth
}

export function writePairingOAuth(filePath: string, record: PairingOAuthRecord | undefined): void {
  writeStateFile(filePath, (current) => ({ ...current, version: 1, pairingOAuth: record }))
}

function samePairingOAuthSnapshot(
  actual: PairingOAuthRecord | undefined,
  expected: PairingOAuthRecord,
): boolean {
  if (actual === undefined) return false
  return actual.gateway === expected.gateway
    && actual.token === expected.token
    && actual.expiresAt === expected.expiresAt
    && actual.refreshToken === expected.refreshToken
    && actual.refreshExpiresAt === expected.refreshExpiresAt
    && actual.grantId === expected.grantId
    && (actual.generation ?? 0) === (expected.generation ?? 0)
}

/** Atomically clear `pairingOAuth` only when the record still matches the
 * complete expected snapshot. The comparison runs inside writeStateFile's
 * single read/modify/atomic-replace door so a stale expiry timer can never
 * delete a newer external record with different expiry/grant fields. */
export function clearPairingOAuthIfMatches(filePath: string, expected: PairingOAuthRecord): boolean {
  let matched = false
  writeStateFile(filePath, (current) => {
    if (!samePairingOAuthSnapshot(current.pairingOAuth, expected)) return current
    matched = true
    return { ...current, version: 1, pairingOAuth: undefined }
  })
  return matched
}

export function readTelemetryState(filePath: string): {
  telemetrySalt?: string
  telemetryPrompted: boolean
  telemetryOptOut: boolean
  telemetryLastHeartbeatDay?: string
  telemetryDailyCounters?: TelemetryDailyCounters
  telemetryTransitionDay?: string
  telemetryLastTransitionKey?: string
  telemetryTransitionFlushes?: number
} {
  const state = readStateFile(filePath)
  return {
    ...(state.telemetrySalt !== undefined ? { telemetrySalt: state.telemetrySalt } : {}),
    telemetryPrompted: state.telemetryPrompted === true,
    telemetryOptOut: state.telemetryOptOut === true,
    ...(state.telemetryLastHeartbeatDay !== undefined ? { telemetryLastHeartbeatDay: state.telemetryLastHeartbeatDay } : {}),
    ...(state.telemetryDailyCounters !== undefined ? { telemetryDailyCounters: state.telemetryDailyCounters } : {}),
    ...(state.telemetryTransitionDay !== undefined ? { telemetryTransitionDay: state.telemetryTransitionDay } : {}),
    ...(state.telemetryLastTransitionKey !== undefined ? { telemetryLastTransitionKey: state.telemetryLastTransitionKey } : {}),
    ...(state.telemetryTransitionFlushes !== undefined ? { telemetryTransitionFlushes: state.telemetryTransitionFlushes } : {}),
  }
}

export function ensureTelemetrySalt(filePath: string): string {
  repairStateFilePermissions(filePath)
  const current = readStateFileStrict(filePath)
  if (current.telemetrySalt !== undefined) return current.telemetrySalt
  const salt = randomBytes(32).toString('hex')
  writeStateFile(filePath, (fresh) => ({
    ...fresh,
    version: 1,
    telemetrySalt: fresh.telemetrySalt ?? salt,
  }))
  return readStateFileStrict(filePath).telemetrySalt ?? salt
}

export function markTelemetryPrompted(filePath: string, prompted = true): void {
  writeStateFile(filePath, (current) => ({ ...current, version: 1, telemetryPrompted: prompted }))
}

export function writeTelemetryProgress(
  filePath: string,
  patch: {
    lastHeartbeatDay?: string | null
    dailyCounters?: TelemetryDailyCounters | null
    transitionDay?: string | null
    lastTransitionKey?: string | null
    transitionFlushes?: number | null
    optOut?: boolean
    prompted?: boolean
  },
): void {
  writeStateFile(filePath, (current) => {
    const next: ZenRemoteStateFile = { ...current, version: 1 }
    if ('lastHeartbeatDay' in patch) {
      next.telemetryLastHeartbeatDay = typeof patch.lastHeartbeatDay === 'string' && TELEMETRY_DAY_PATTERN.test(patch.lastHeartbeatDay)
        ? patch.lastHeartbeatDay
        : undefined
    }
    if ('dailyCounters' in patch) {
      next.telemetryDailyCounters = patch.dailyCounters === null || patch.dailyCounters === undefined
        ? undefined
        : normalizeTelemetryDailyCounters(patch.dailyCounters)
    }
    if ('transitionDay' in patch) {
      next.telemetryTransitionDay = typeof patch.transitionDay === 'string' && TELEMETRY_DAY_PATTERN.test(patch.transitionDay)
        ? patch.transitionDay
        : undefined
    }
    if ('lastTransitionKey' in patch) {
      next.telemetryLastTransitionKey = typeof patch.lastTransitionKey === 'string' && patch.lastTransitionKey.length > 0 && patch.lastTransitionKey.length <= 200
        ? patch.lastTransitionKey
        : undefined
    }
    if ('transitionFlushes' in patch) {
      next.telemetryTransitionFlushes = typeof patch.transitionFlushes === 'number' && Number.isInteger(patch.transitionFlushes) && patch.transitionFlushes >= 0
        ? patch.transitionFlushes
        : undefined
    }
    if ('optOut' in patch && typeof patch.optOut === 'boolean') {
      next.telemetryOptOut = patch.optOut ? true : undefined
    }
    if ('prompted' in patch && typeof patch.prompted === 'boolean') {
      next.telemetryPrompted = patch.prompted
    }
    return next
  })
}

/**
 * The local TOFU anchor for one peer's public key, the defense
 * against a COMPROMISED GATEWAY feeding this machine a substituted
 * identity: the peer network's self-certifying ids are only as good as the
 * first (nodeId, publicKey) pair this machine chose to believe.
 *
 * First sight pins the key and answers `pinned-new`; an identical key
 * answers `matched` (a read, not a write); a DIFFERENT key for a pinned id
 * answers `key-mismatch` naming the anchored key and NEVER overwrites —
 * moving the anchor is {@link repinPeerKey}'s job, behind an explicit user
 * action only. A key whose hash does not produce `nodeId` is refused as
 * `invalid-self-cert` before anything is read from disk.
 */
export function verifyOrPinPeerKey(
  filePath: string,
  nodeId: string,
  publicKeyHex: string,
  now?: number,
): VerifyOrPinPeerKeyResult {
  if (!verifySelfCertifyingNodeId(nodeId, publicKeyHex)) return { ok: false, code: 'invalid-self-cert' }
  const key = publicKeyHex.toLowerCase()
  const pinned = readStateFile(filePath).pinnedPeers?.[nodeId]
  if (pinned === undefined) {
    const at = now ?? Date.now()
    writeStateFile(filePath, (current) => ({
      ...current,
      version: 1,
      pinnedPeers: { ...current.pinnedPeers, [nodeId]: { publicKeyHex: key, firstSeenAt: at, updatedAt: at } },
    }))
    return { ok: true, status: 'pinned-new' }
  }
  if (pinned.publicKeyHex === key) return { ok: true, status: 'matched' }
  return { ok: false, code: 'key-mismatch', expectedPublicKeyHex: pinned.publicKeyHex }
}

/**
 * Move a TOFU anchor to a NEW key — ONLY for the machine's user explicitly
 * choosing "trust the new identity" after a legitimate re-key (or the
 * `key-mismatch` above). The replacement must itself be self-certifying for
 * the nodeId; anything else is refused and the anchor stays put. Answers
 * whether the anchor moved.
 */
export function readPinnedPeers(filePath: string): Readonly<Record<string, PinnedPeerKey>> {
  return readStateFile(filePath).pinnedPeers ?? {}
}

export function repinPeerKey(filePath: string, nodeId: string, newPublicKeyHex: string, now?: number): boolean {
  if (!verifySelfCertifyingNodeId(nodeId, newPublicKeyHex)) return false
  const key = newPublicKeyHex.toLowerCase()
  const at = now ?? Date.now()
  writeStateFile(filePath, (current) => {
    const pins: Record<string, PinnedPeerKey> = { ...current.pinnedPeers }
    const existing = pins[nodeId]
    pins[nodeId] = {
      publicKeyHex: key,
      firstSeenAt: existing !== undefined ? existing.firstSeenAt : at,
      updatedAt: at,
    }
    return { ...current, version: 1, pinnedPeers: pins }
  })
  return true
}
