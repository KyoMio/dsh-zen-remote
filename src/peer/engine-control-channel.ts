import { hostname as osHostname } from 'node:os'

import { computeJoinKeyProof, signGatewayChallenge } from './crypto.js'
import type { PeerIdentityKeyPair } from './crypto.js'
import { decodeFrameHeader, PeerFrameType } from './wire.js'
import { parseSemver, PEER_WIRE_COMPAT_LEVEL } from './version-sync.js'
import { WsClient } from './ws-client.js'
import {
  readPeerNetwork,
  readPeerRevokedNotice,
  writePeerNetwork,
  writePeerRevokedNotice,
} from '../state-store.js'
import { parseHostedPwaGuidance, type HostedPwaGuidance } from '../hosted-pwa/guidance.js'
import { isHostedFrameBuffer } from '../hosted-pwa/protocol.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'
import type { PeerNatType } from './punch.js'
import type { PeerMemberRecord } from './engine-punch-scheduler.js'
import { parsePeerNatType, parsePortDelta, parseStartAfterMs } from './engine-punch-scheduler.js'
import { sameWelcomeStun } from './engine-network-stun.js'

export type PeerGatewayState =
  | 'unconfigured'
  | 'connecting'
  | 'pending-approval'
  | 'authorized'
  | 'mismatch'
  | 'paused'
  | 'revoked'
  | 'incompatible'
  | 'offline'

export interface AnnouncePeerPayload {
  nodeId: string
  publicKeyHex: string
  name?: string | null
  lanEndpoints?: string[] | null
  reflexiveEndpoint?: string | null
  natType?: PeerNatType | null
  portDelta?: number | null
  connSeq?: number | null
  continuityId?: string | null
  pluginVersion?: string | null
  startPunch: boolean
  deferMount?: boolean
  prefetchedNets?: NetworkInterfacesDict | null
}

export interface ControlChannelClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface PeerControlChannelDeps {
  runtimeId: string
  stateFile: string
  identity: PeerIdentityKeyPair
  clock: ControlChannelClock
  hasCustomClock: boolean
  wsReconnectBaseMs: number
  wsReconnectMaxMs: number
  wsAuthTimeoutMs: number
  edgeRelayOrigin?: string | null
  serverName: () => string
  pluginVersion?: () => string
  recommendedGatewayVersion?: () => string
  log: (line: string) => void
  onHostedFrame?: (bytes: Buffer) => void
  onHostedGuidance?: (guidance: HostedPwaGuidance | null) => void
  onHostedUpdated?: () => void
  onTelemetryError?: (ev: {
    subsystem: 'peer_ws' | 'peer_relay'
    errorCode: 'ws_handshake_failed' | 'ws_keepalive_timeout' | 'ws_denied' | 'version_incompatible' | 'quota_exceeded'
  }) => void
  isStopped: () => boolean
  getLanEndpoints: () => string[]
  isEdgeRelayEnabled: () => boolean
  handleEdgeControl: (message: Record<string, unknown>) => boolean
  resetEdgeRelay: () => void
  trySendEdgeHostedFrame: (bytes: Uint8Array) => boolean
  hasEdgeRelayRoute: () => boolean
  hasMux: () => boolean
  handleMuxGatewayFrame: (data: Buffer) => void
  setMuxPeerName: (nodeId: string, name: string) => void
  syncMuxRelayFrameLimit: () => void
  setGatewayMaxRelayFrameBytes: (bytes: number) => void
  getMembers: () => ReadonlyMap<string, PeerMemberRecord>
  announcePeer: (payload: AnnouncePeerPayload) => void
  memberGone: (nodeId: string, transient?: boolean) => void
  clearOfflinePeersAndUnmount: () => void
  updateMountedName: (nodeId: string, name: string) => void
  refreshMounts: () => void
  clearGoneGrace: (nodeId: string) => void
  armGoneGrace: (nodeId: string) => void
  clearAllPendingPunchTimers: () => void
  scheduleDelayedPunch: (
    peerId: string,
    publicKeyHex: string,
    reflexiveEndpoint: string | null,
    delayMs: number,
    onReady: () => void,
  ) => void
  switchAllPeersToRelay: () => void
  applyGatewayPeerTuning: (raw: unknown) => void
  repunchEligiblePeers: (opts?: { logPunch?: boolean }) => void
  readNetworkInterfaces: () => NetworkInterfacesDict | null
  syncSelfLanKey: (prefetched?: NetworkInterfacesDict | null, opts?: { triggerRepunch?: boolean }) => boolean
  startAddressWatch: (activeWs: WsClient, continuity: string | null, initialNets: NetworkInterfacesDict | null, isCurrentWs: () => boolean) => void
  stopAddressWatch: () => void
  cancelStunProbeFlight: () => void
  resetLossStunCooldown: () => void
  invalidateStunEpoch: () => void
  getLastWelcomeStun: () => unknown
  setLastWelcomeStun: (stun: unknown) => void
  runStunProbeOnce: (welcomeStun: unknown) => void
  applyNatUpdated: (rawNat: unknown) => void
  clearLocalNatType: () => void
  armPathReport: () => void
  armEdgeHealth: () => void
  schedulePathReport: () => void
  resetActiveSession: () => void
}

export interface PeerControlChannel {
  isEdgeRelayAllowed(gatewayHttpOrigin: string): boolean
  sendControl(message: Record<string, unknown>): void
  sendWsBinary(bytes: Uint8Array): boolean
  sendHostedFrame(bytes: Uint8Array): boolean
  receiveRelayFrame(data: Buffer): void
  announceSelfName(name: string): void
  connectWs(): void
  reconnectIfIdle(): void
  isWsOpen(): boolean
  getGatewayState(): PeerGatewayState
  setGatewayState(next: PeerGatewayState): void
  getNetworkId(): string | null
  setNetworkId(id: string | null): void
  getDeniedReason(): string | null
  setDeniedReason(reason: string | null): void
  getPauseReason(): 'member' | 'quota' | null
  getRelayQuotaExhausted(): boolean
  getMaxPeers(): number | null
  getCapFromGateway(): number | null
  setCapFromGateway(cap: number | null): void
  getForceRelay(): boolean
  getConnEpoch(): number
  getSelfWsReanchorEpoch(): number
  isSelfWsResumed(): boolean
  hasReceivedWelcome(): boolean
  getGatewayVersion(): string | null
  getRecommendedPluginVersion(): string | null
  getGatewayWireCompatLevel(): number | null
  setPendingJoinPermit(permit: string | undefined): void
  prepareForConnect(networkId: string, capFromGateway: number | null): void
  resetSessionState(): void
  stop(): void
}

const TRANSIENT_DENIED_REASONS = new Set([
  'gateway storage unavailable',
  'timestamp out of range',
  'admission changed',
])

export const parseConnSeq = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null

export const parseContinuityId = (value: unknown): string | null =>
  typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) ? value : null

class PeerControlChannelImpl implements PeerControlChannel {
  private readonly deps: PeerControlChannelDeps
  private networkId: string | null = null
  private pendingJoinPermit: string | undefined
  private gatewayState: PeerGatewayState = 'unconfigured'
  private deniedReason: string | null = null
  private pauseReason: 'member' | 'quota' | null = null
  private relayQuotaExhausted = false
  private maxPeers: number | null = null
  private capFromGateway: number | null = null
  private connEpoch = 0
  private ws: WsClient | null = null
  private wsAttempt = 0
  private wsReconnectTimer: unknown = null
  private incompatibleRetryTimer: unknown = null
  private wsAuthTimer: unknown = null
  private wsReconnectable = true
  private wsHadOpen = false
  private wsClosedAfterOpen = false
  private selfWsReanchorEpoch = 0
  private selfContinuityId: string | null = null
  private selfWsResumed = false
  private receivedWelcome = false
  private gatewayVersionFromGateway: string | null = null
  private recommendedPluginVersionFromGateway: string | null = null
  private gatewayWireCompatLevel: number | null = null
  private forceRelayFromGateway = false

  constructor(deps: PeerControlChannelDeps) {
    this.deps = deps
  }

  isEdgeRelayAllowed = (gatewayHttpOrigin: string): boolean => {
    if (this.deps.edgeRelayOrigin === undefined) return true
    if (this.deps.edgeRelayOrigin === null || this.deps.edgeRelayOrigin.trim() === '') return false
    try {
      return new URL(gatewayHttpOrigin).origin === new URL(this.deps.edgeRelayOrigin).origin
    } catch {
      return false
    }
  }

  sendControl = (message: Record<string, unknown>): void => {
    if (this.ws === null || this.ws.state !== 'open') return
    try {
      this.ws.send(JSON.stringify(message))
    } catch {
    }
  }

  sendWsBinary = (bytes: Uint8Array): boolean => {
    if (this.ws === null || this.ws.state !== 'open') return false
    try {
      this.ws.send(bytes, bytes[3] !== PeerFrameType.DATA)
      return true
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ERR_PEER_BACKPRESSURE') return false
      this.deps.log(`peer engine: gateway ws send failed: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  sendHostedFrame = (bytes: Uint8Array): boolean => {
    if (this.deps.isEdgeRelayEnabled() && this.deps.hasEdgeRelayRoute()) {
      return this.deps.trySendEdgeHostedFrame(bytes)
    }
    if (this.ws !== null && this.ws.state === 'open' && this.gatewayState === 'authorized') {
      try {
        this.ws.send(bytes)
        return true
      } catch {
        return false
      }
    }
    return false
  }

  receiveRelayFrame = (data: Buffer): void => {
    if (!this.deps.hasMux() || (this.gatewayState !== 'authorized' && this.gatewayState !== 'offline' && this.gatewayState !== 'connecting')) return
    const header = decodeFrameHeader(data)
    if (header === null || this.deps.getMembers().get(header.srcNodeId)?.state !== 'eligible') return
    this.deps.handleMuxGatewayFrame(data)
  }

  private clearAuthDeadline(): void {
    if (this.wsAuthTimer !== null) this.deps.clock.clearTimeout(this.wsAuthTimer)
    this.wsAuthTimer = null
  }

  private scheduleReconnect(): void {
    if (this.deps.isStopped() || !this.wsReconnectable || this.wsReconnectTimer !== null) return
    const baseDelay = Math.min(this.deps.wsReconnectBaseMs * 2 ** this.wsAttempt, this.deps.wsReconnectMaxMs)
    const delay = !this.deps.hasCustomClock
      ? Math.max(50, Math.round(baseDelay * (0.7 + Math.random() * 0.3)))
      : baseDelay
    this.wsAttempt += 1
    this.wsReconnectTimer = this.deps.clock.setTimeout(() => {
      this.wsReconnectTimer = null
      if (!this.deps.isStopped()) this.connectWs()
    }, delay)
  }

  private handleChallenge(message: Record<string, unknown>): void {
    const net = readPeerNetwork(this.deps.stateFile)
    const challengeHex = message['challengeHex']
    if (net === undefined || typeof challengeHex !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(challengeHex)) return
    const timestamp = this.deps.clock.now()
    const selfPluginVer = parseSemver(this.deps.pluginVersion?.())?.normalized
    const recGwVer = parseSemver(this.deps.recommendedGatewayVersion?.())?.normalized
    this.sendControl({
      type: 'auth',
      networkId: net.networkId,
      nodeId: this.deps.identity.nodeId,
      publicKeyHex: this.deps.identity.publicKeyHex,
      name: this.deps.serverName(),
      lanEndpoints: this.deps.getLanEndpoints(),
      pauseHold: true,
      relayEdgeVersion: 1,
      reconnect: net.everAdmitted === true,
      wireCompatLevel: PEER_WIRE_COMPAT_LEVEL,
      ...(selfPluginVer !== undefined ? { pluginVersion: selfPluginVer } : {}),
      ...(recGwVer !== undefined ? { recommendedGatewayVersion: recGwVer } : {}),
      timestamp,
      signatureHex: signGatewayChallenge({
        privateKeyHex: this.deps.identity.privateKeyHex,
        publicKeyHex: this.deps.identity.publicKeyHex,
        challengeHex,
        networkId: net.networkId,
        nodeId: this.deps.identity.nodeId,
        timestamp,
        ...(message['peerReconnectVersion'] === 1 ? { runtimeId: this.deps.runtimeId } : {}),
      }),
      ...(message['peerReconnectVersion'] === 1 ? { runtimeId: this.deps.runtimeId } : {}),
      ...(net.joinKey !== undefined
        ? { joinKeyProofHex: computeJoinKeyProof({ joinKey: net.joinKey, challengeHex, networkId: net.networkId, nodeId: this.deps.identity.nodeId }) }
        : {}),
      ...(this.pendingJoinPermit !== undefined ? { joinPermit: this.pendingJoinPermit } : {}),
    })
  }

  private persistWelcomeMetadata(
    status: 'authorized' | 'pending' | 'mismatch' | 'paused',
    message: Record<string, unknown>,
  ): void {
    const announcedCap = message['maxPeers']
    const validCap =
      typeof announcedCap === 'number' && Number.isSafeInteger(announcedCap) && announcedCap >= 2
        ? announcedCap
        : undefined
    if (validCap !== undefined) this.maxPeers = validCap
    const announcedRtt = message['peerDirectMaxRttMs']
    const validRtt =
      typeof announcedRtt === 'number' && Number.isSafeInteger(announcedRtt) && announcedRtt >= 0 && announcedRtt <= 10_000
        ? announcedRtt
        : undefined
    if (validRtt !== undefined) this.capFromGateway = validRtt
    const markAdmitted = status === 'authorized' || status === 'paused'
    const net = readPeerNetwork(this.deps.stateFile)
    if (net !== undefined) {
      const needCap = validCap !== undefined && net.maxPeersFromGateway !== validCap
      const needRtt = validRtt !== undefined && net.peerDirectMaxRttMsFromGateway !== validRtt
      const needAdmit = markAdmitted && net.everAdmitted !== true
      if (needCap || needRtt || needAdmit) {
        writePeerNetwork(this.deps.stateFile, {
          ...net,
          ...(validCap !== undefined ? { maxPeersFromGateway: validCap } : {}),
          ...(validRtt !== undefined ? { peerDirectMaxRttMsFromGateway: validRtt } : {}),
          ...(markAdmitted ? { everAdmitted: true } : {}),
        })
      }
    }
    if (markAdmitted && readPeerRevokedNotice(this.deps.stateFile) !== undefined) {
      writePeerRevokedNotice(this.deps.stateFile, undefined)
    }
  }

  private handleAuthorizedWelcome(message: Record<string, unknown>): void {
    const continuity = parseContinuityId(message['continuityId'])
    this.selfWsResumed = continuity !== null && continuity === this.selfContinuityId
    this.selfContinuityId = continuity
    const activeWs = this.ws
    const initialNets = this.deps.readNetworkInterfaces()
    if (activeWs !== null) {
      this.deps.startAddressWatch(activeWs, continuity, initialNets, () => this.ws === activeWs)
    } else {
      this.deps.stopAddressWatch()
    }
    this.gatewayState = 'authorized'
    this.deniedReason = null
    this.pauseReason = null
    this.relayQuotaExhausted = message['relayQuotaExhausted'] === true
    this.forceRelayFromGateway = message['forceRelay'] === true
    if (this.forceRelayFromGateway) this.deps.switchAllPeersToRelay()
    const rawFrameLimit = message['maxRelayFrameBytes']
    this.deps.setGatewayMaxRelayFrameBytes(
      typeof rawFrameLimit === 'number' && Number.isInteger(rawFrameLimit) && rawFrameLimit >= 1200
        ? rawFrameLimit
        : 1200,
    )
    this.deps.syncMuxRelayFrameLimit()
    this.deps.setLastWelcomeStun(message['stun'] ?? null)
    this.deps.applyGatewayPeerTuning(message['peerTuning'])
    this.deps.syncSelfLanKey(initialNets, { triggerRepunch: false })
    const livePeerIds = new Set<string>()
    for (const peer of Array.isArray(message['peers']) ? (message['peers'] as Array<Record<string, unknown>>) : []) {
      if (typeof peer?.nodeId !== 'string' || typeof peer?.publicKeyHex !== 'string') continue
      livePeerIds.add(peer.nodeId.toLowerCase())
      const peerNat = parsePeerNatType(peer.natType)
      const peerDelta = parsePortDelta(peer.portDelta)
      this.deps.announcePeer({
        nodeId: peer.nodeId,
        publicKeyHex: peer.publicKeyHex,
        name: typeof peer.name === 'string' ? peer.name : null,
        lanEndpoints: Array.isArray(peer.lanEndpoints) ? (peer.lanEndpoints as string[]) : null,
        reflexiveEndpoint: typeof peer.reflexiveEndpoint === 'string' ? peer.reflexiveEndpoint : null,
        ...(peerNat !== undefined ? { natType: peerNat } : {}),
        ...(peerDelta !== undefined ? { portDelta: peerDelta } : {}),
        connSeq: parseConnSeq(peer.connSeq),
        continuityId: parseContinuityId(peer.continuityId),
        pluginVersion: parseSemver(peer.pluginVersion)?.normalized ?? null,
        startPunch: !this.forceRelayFromGateway,
        deferMount: true,
        prefetchedNets: initialNets,
      })
    }
    const members = this.deps.getMembers()
    for (const existingId of [...members.keys()]) {
      if (livePeerIds.has(existingId)) {
        this.deps.clearGoneGrace(existingId)
        continue
      }
      const existing = members.get(existingId)
      if (existing !== undefined && (existing.directActive || existing.path === 'lan' || existing.path === 'p2p')) {
        this.deps.armGoneGrace(existingId)
      } else {
        this.deps.memberGone(existingId)
      }
    }
    this.deps.refreshMounts()
    if (!this.forceRelayFromGateway) this.deps.runStunProbeOnce(message['stun'])
    this.deps.armPathReport()
    this.deps.armEdgeHealth()
    this.deps.schedulePathReport()
    this.deps.onHostedGuidance?.(parseHostedPwaGuidance(message['hostedPwa']))
  }

  private handleWelcome(message: Record<string, unknown>): void {
    const status = message['status']
    if (status !== 'authorized' && status !== 'pending' && status !== 'mismatch' && status !== 'paused') return
    const nextAuthorized = status === 'authorized'
    const nextForceRelay = message['forceRelay'] === true
    const nextStun = message['stun'] ?? null
    const authorizationChanged = nextAuthorized !== (this.gatewayState === 'authorized')
    const forceRelayChanged = nextAuthorized && nextForceRelay !== this.forceRelayFromGateway
    const stunChanged = !sameWelcomeStun(nextStun, this.deps.getLastWelcomeStun())
    if (authorizationChanged || forceRelayChanged || stunChanged) this.deps.cancelStunProbeFlight()
    if (stunChanged) this.deps.invalidateStunEpoch()
    this.deps.clearAllPendingPunchTimers()
    this.pendingJoinPermit = undefined
    if (!this.deps.isEdgeRelayEnabled() || this.gatewayState !== 'authorized' || status !== 'authorized') {
      this.deps.resetEdgeRelay()
    }
    if (this.wsClosedAfterOpen) {
      this.wsClosedAfterOpen = false
      this.selfWsReanchorEpoch += 1
    }
    this.wsHadOpen = true
    this.wsAttempt = 0
    this.clearAuthDeadline()
    this.deniedReason = null
    this.receivedWelcome = true
    this.gatewayVersionFromGateway = parseSemver(message['gatewayVersion'])?.normalized ?? null
    this.recommendedPluginVersionFromGateway = parseSemver(message['recommendedPluginVersion'])?.normalized ?? null
    this.gatewayWireCompatLevel =
      typeof message['wireCompatLevel'] === 'number' && Number.isInteger(message['wireCompatLevel'])
        ? (message['wireCompatLevel'] as number)
        : null
    this.persistWelcomeMetadata(status, message)
    if (status === 'authorized') {
      this.handleAuthorizedWelcome(message)
      return
    }
    this.deps.onHostedGuidance?.(null)
    this.selfContinuityId = null
    for (const existingId of [...this.deps.getMembers().keys()]) this.deps.memberGone(existingId)
    if (status === 'pending') {
      this.pauseReason = null
      this.relayQuotaExhausted = false
      this.gatewayState = 'pending-approval'
    } else if (status === 'mismatch') {
      this.pauseReason = null
      this.relayQuotaExhausted = false
      this.gatewayState = 'mismatch'
    } else {
      this.pauseReason = message['pauseReason'] === 'quota' ? 'quota' : 'member'
      this.relayQuotaExhausted = false
      this.gatewayState = 'paused'
    }
  }

  private handleDenied(message: Record<string, unknown>): void {
    this.clearAuthDeadline()
    this.deps.clearAllPendingPunchTimers()
    this.deps.cancelStunProbeFlight()
    this.deps.resetLossStunCooldown()
    const reason = typeof message['reason'] === 'string' ? message['reason'] : ''
    if (reason.startsWith('version-incompatible:')) {
      this.deniedReason = reason
      this.wsReconnectable = false
      this.gatewayState = 'incompatible'
      const gwVer = parseSemver(message['gatewayVersion'])?.normalized ?? null
      if (gwVer !== null) this.gatewayVersionFromGateway = gwVer
      for (const existingId of [...this.deps.getMembers().keys()]) this.deps.memberGone(existingId, false)
      this.deps.clearOfflinePeersAndUnmount()
      this.deps.log(`peer engine: gateway version incompatible (${reason}) — retrying in 5m`)
      try { this.deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'version_incompatible' }) } catch {}
      if (this.incompatibleRetryTimer !== null) this.deps.clock.clearTimeout(this.incompatibleRetryTimer)
      this.incompatibleRetryTimer = this.deps.clock.setTimeout(() => {
        this.incompatibleRetryTimer = null
        if (!this.deps.isStopped() && this.gatewayState === 'incompatible') {
          this.wsReconnectable = true
          this.gatewayState = 'offline'
          this.connectWs()
        }
      }, 5 * 60_000)
      ;(this.incompatibleRetryTimer as { unref?: () => void } | undefined)?.unref?.()
      try { this.ws?.close() } catch {}
      return
    }
    if (reason.includes('paused')) {
      this.deniedReason = reason !== '' ? reason : null
      this.pauseReason = /quota|suspended|entitlement/i.test(reason) ? 'quota' : 'member'
      this.relayQuotaExhausted = false
      this.wsReconnectable = false
      this.gatewayState = 'paused'
      for (const existingId of [...this.deps.getMembers().keys()]) this.deps.memberGone(existingId)
      this.deps.log(`peer engine: gateway paused (${reason})`)
      try { this.ws?.close() } catch {}
      return
    }
    if (TRANSIENT_DENIED_REASONS.has(reason)) {
      this.deniedReason = reason
      this.wsReconnectable = true
      this.gatewayState = 'offline'
      for (const existingId of [...this.deps.getMembers().keys()]) this.deps.memberGone(existingId)
      this.deps.log(`peer engine: gateway transient denial (${reason}) — retaining credentials for retry`)
      try { this.ws?.close() } catch {}
      return
    }
    const prevNet = readPeerNetwork(this.deps.stateFile)
    const wasAdmitted =
      prevNet?.everAdmitted === true ||
      this.gatewayState === 'authorized' ||
      this.gatewayState === 'paused' ||
      this.gatewayState === 'mismatch'
    if (wasAdmitted) {
      const deviceName = this.deps.serverName().trim() || osHostname().trim() || this.deps.identity.nodeId
      writePeerRevokedNotice(this.deps.stateFile, {
        deviceName,
        gatewayHost: prevNet?.gatewayHttpOrigin ?? '',
        networkId: prevNet?.networkId ?? this.networkId ?? '',
        reason: reason || 'revoked',
        revokedAt: this.deps.clock.now(),
      })
    }
    this.deps.resetActiveSession()
    this.networkId = null
    writePeerNetwork(this.deps.stateFile, undefined)
    this.deniedReason = reason !== '' ? reason : null
    this.pauseReason = null
    this.relayQuotaExhausted = false
    this.gatewayState = 'revoked'
    this.deps.log(`peer engine: gateway denied (${reason || 'no reason'})`)
    try { this.deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_denied' }) } catch {}
  }

  private handlePaused(message: Record<string, unknown>): void {
    this.deps.clearAllPendingPunchTimers()
    this.selfContinuityId = null
    this.deps.stopAddressWatch()
    this.deps.resetEdgeRelay()
    this.relayQuotaExhausted = false
    if (this.gatewayState !== 'authorized') return
    this.connEpoch += 1
    this.deps.cancelStunProbeFlight()
    this.deps.resetLossStunCooldown()
    this.deps.clearLocalNatType()
    this.pauseReason = message['pauseReason'] === 'quota' ? 'quota' : 'member'
    this.gatewayState = 'paused'
    for (const existingId of [...this.deps.getMembers().keys()]) this.deps.memberGone(existingId)
    this.deps.log(`peer engine: paused by gateway (${this.pauseReason}) — control connection held for resume`)
  }

  private handlePunchCoordinate(message: Record<string, unknown>): void {
    if (this.forceRelayFromGateway) return
    if (typeof message['peerNodeId'] !== 'string' || typeof message['publicKeyHex'] !== 'string') return
    const peerId = (message['peerNodeId'] as string).toLowerCase()
    const ver = parseSemver(message['pluginVersion'])?.normalized
    const peerNat = parsePeerNatType(message['natType'])
    const peerDelta = parsePortDelta(message['portDelta'])
    const delayMs = parseStartAfterMs(message['startAfterMs'])
    const reflexiveEndpoint = typeof message['reflexiveEndpoint'] === 'string' ? message['reflexiveEndpoint'] : null
    const payload: AnnouncePeerPayload = {
      nodeId: message['peerNodeId'] as string,
      publicKeyHex: message['publicKeyHex'] as string,
      name: null,
      lanEndpoints: Array.isArray(message['lanEndpoints']) ? (message['lanEndpoints'] as string[]) : null,
      reflexiveEndpoint,
      ...(peerNat !== undefined ? { natType: peerNat } : {}),
      ...(peerDelta !== undefined ? { portDelta: peerDelta } : {}),
      connSeq: parseConnSeq(message['connSeq']),
      ...(ver !== undefined ? { pluginVersion: ver } : {}),
      startPunch: true,
    }
    this.deps.scheduleDelayedPunch(peerId, payload.publicKeyHex, reflexiveEndpoint, delayMs, () => {
      this.deps.announcePeer(payload)
    })
  }

  private handleNetworkUpdated(message: Record<string, unknown>): void {
    if (message['networkId'] !== this.networkId) return
    const stunChanged = message['stun'] !== undefined && !sameWelcomeStun(message['stun'], this.deps.getLastWelcomeStun())
    if (message['stun'] !== undefined) this.deps.setLastWelcomeStun(message['stun'])
    const announcedForceRelay = typeof message['forceRelay'] === 'boolean' ? (message['forceRelay'] as boolean) : undefined
    const forceRelayChanged = announcedForceRelay !== undefined && announcedForceRelay !== this.forceRelayFromGateway
    if (forceRelayChanged || stunChanged) this.deps.cancelStunProbeFlight()
    if (stunChanged) this.deps.invalidateStunEpoch()
    if (forceRelayChanged) {
      this.forceRelayFromGateway = announcedForceRelay
      if (this.forceRelayFromGateway) {
        this.deps.switchAllPeersToRelay()
      } else {
        this.deps.log('peer engine: gateway disabled forceRelay — restoring direct punch')
        this.deps.invalidateStunEpoch()
        this.deps.resetLossStunCooldown()
        const lastStun = this.deps.getLastWelcomeStun()
        if (lastStun !== null) this.deps.runStunProbeOnce(lastStun)
        this.deps.repunchEligiblePeers({ logPunch: true })
      }
    }
    if (message['peerTuning'] !== undefined) {
      this.deps.applyGatewayPeerTuning(message['peerTuning'])
    }
    const announced = message['maxPeers']
    const capOk = typeof announced === 'number' && Number.isSafeInteger(announced) && announced >= 2 && announced <= 64
    const announcedRtt = message['peerDirectMaxRttMs']
    const rttOk = typeof announcedRtt === 'number' && Number.isSafeInteger(announcedRtt) && announcedRtt >= 0 && announcedRtt <= 10_000
    if (!capOk && !rttOk) return
    const capChanged = capOk && announced !== this.maxPeers
    const rttChanged = rttOk && announcedRtt !== this.capFromGateway
    if (!capChanged && !rttChanged) return
    if (capChanged) this.maxPeers = announced as number
    if (rttChanged) this.capFromGateway = announcedRtt as number
    const net = readPeerNetwork(this.deps.stateFile)
    if (net !== undefined && net.networkId === this.networkId) {
      const needCap = capChanged && net.maxPeersFromGateway !== announced
      const needRtt = rttChanged && net.peerDirectMaxRttMsFromGateway !== announcedRtt
      if (needCap || needRtt) {
        writePeerNetwork(this.deps.stateFile, {
          ...net,
          ...(needCap ? { maxPeersFromGateway: announced as number } : {}),
          ...(needRtt ? { peerDirectMaxRttMsFromGateway: announcedRtt as number } : {}),
        })
      }
    }
    this.deps.refreshMounts()
  }

  private handleAuthorizedControl(type: unknown, message: Record<string, unknown>): void {
    if (type === 'peer-joined') {
      if (typeof message['nodeId'] !== 'string' || typeof message['publicKeyHex'] !== 'string') return
      const peerNat = parsePeerNatType(message['natType'])
      const peerDelta = parsePortDelta(message['portDelta'])
      this.deps.announcePeer({
        nodeId: message['nodeId'] as string,
        publicKeyHex: message['publicKeyHex'] as string,
        name: typeof message['name'] === 'string' ? message['name'] : null,
        lanEndpoints: Array.isArray(message['lanEndpoints']) ? (message['lanEndpoints'] as string[]) : null,
        reflexiveEndpoint: typeof message['reflexiveEndpoint'] === 'string' ? message['reflexiveEndpoint'] : null,
        ...(peerNat !== undefined ? { natType: peerNat } : {}),
        ...(peerDelta !== undefined ? { portDelta: peerDelta } : {}),
        connSeq: parseConnSeq(message['connSeq']),
        continuityId: parseContinuityId(message['continuityId']),
        pluginVersion: parseSemver(message['pluginVersion'])?.normalized ?? null,
        startPunch: !this.forceRelayFromGateway,
      })
      return
    }
    if (type === 'peer-renamed') {
      if (typeof message['nodeId'] !== 'string' || typeof message['name'] !== 'string') return
      const rid = (message['nodeId'] as string).toLowerCase()
      const newName = (message['name'] as string).trim()
      if (newName === '') return
      const member = this.deps.getMembers().get(rid)
      if (member !== undefined) {
        member.name = newName
        this.deps.setMuxPeerName(rid, newName)
        this.deps.updateMountedName(rid, newName)
      }
      return
    }
    if (type === 'peer-left' || type === 'peer-paused') {
      if (typeof message['nodeId'] === 'string') this.deps.memberGone(message['nodeId'])
      this.deps.refreshMounts()
      return
    }
    if (type === 'punch-coordinate') {
      this.handlePunchCoordinate(message)
      return
    }
    if (type === 'network-updated') {
      this.handleNetworkUpdated(message)
    }
  }

  private handleControl(message: Record<string, unknown>): void {
    const type = message['type']
    if (type === 'challenge') { this.handleChallenge(message); return }
    if (type === 'welcome') { this.handleWelcome(message); return }
    if (type === 'hosted-pwa-updated' && this.gatewayState === 'authorized') { this.deps.onHostedUpdated?.(); return }
    if (this.deps.isEdgeRelayEnabled() && this.gatewayState === 'authorized' && this.deps.handleEdgeControl(message)) return
    if (!this.deps.isEdgeRelayEnabled() && (type === 'relay-catalog' || type === 'relay-ticket' || type === 'relay-residence')) return
    if (type === 'nat-updated' && this.gatewayState === 'authorized' && !this.forceRelayFromGateway) {
      this.deps.applyNatUpdated(message['natType'])
      return
    }
    if (type === 'denied') { this.handleDenied(message); return }
    if (type === 'paused') { this.handlePaused(message); return }
    if (type === 'relay-quota-status' && this.gatewayState === 'authorized') {
      const nextExhausted = message['exhausted'] === true
      if (nextExhausted && !this.relayQuotaExhausted) {
        try { this.deps.onTelemetryError?.({ subsystem: 'peer_relay', errorCode: 'quota_exceeded' }) } catch {}
      }
      this.relayQuotaExhausted = nextExhausted
      return
    }
    if (this.gatewayState !== 'authorized') return
    this.handleAuthorizedControl(type, message)
  }

  connectWs = (): void => {
    if (this.deps.isStopped() || this.ws !== null) return
    const net = readPeerNetwork(this.deps.stateFile)
    if (net === undefined) {
      this.gatewayState = 'unconfigured'
      return
    }
    this.networkId = net.networkId
    this.gatewayState = 'connecting'
    let client: WsClient
    try {
      client = new WsClient(`${net.gatewayWsUrl.replace(/\/+$/, '')}/peer/v1/ws`, {}, { maxPendingBytes: 16 * 1024 * 1024 })
    } catch (err) {
      this.deps.log(`peer engine: ws dial failed: ${err instanceof Error ? err.message : String(err)}`)
      try { this.deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_handshake_failed' }) } catch {}
      this.gatewayState = 'offline'
      this.scheduleReconnect()
      return
    }
    this.ws = client
    let authTimedOut = false
    client.on('open', () => {
      if (this.ws !== client) return
      if (this.wsClosedAfterOpen) {
        this.wsClosedAfterOpen = false
        this.selfWsReanchorEpoch += 1
      }
      this.wsHadOpen = true
      if (this.gatewayState !== 'connecting') return
      this.wsAuthTimer = this.deps.clock.setTimeout(() => {
        if (this.deps.isStopped() || this.ws !== client || this.gatewayState !== 'connecting') return
        this.clearAuthDeadline()
        authTimedOut = true
        this.gatewayState = 'offline'
        this.deps.log('peer engine: gateway authentication timeout')
        try { this.deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_keepalive_timeout' }) } catch {}
        client.close(1000, 'authentication timeout')
      }, this.deps.wsAuthTimeoutMs)
    })
    client.on('message', (data, isBinary) => {
      if (this.ws !== client || authTimedOut) return
      if (isBinary) {
        if (this.gatewayState !== 'authorized') return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        if (isHostedFrameBuffer(buf)) {
          this.deps.onHostedFrame?.(buf)
          return
        }
        if (!this.deps.hasMux()) return
        this.receiveRelayFrame(data)
        return
      }
      let message: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(data.toString('utf8'))
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        message = parsed as Record<string, unknown>
      } catch {
        return
      }
      this.handleControl(message)
    })
    client.on('close', (code, reason) => {
      this.deps.log(`peer engine: gateway ws closed (code=${code} reason=${reason || '—'} state=${this.gatewayState})`)
      if (this.ws !== client) return
      this.deps.stopAddressWatch()
      this.clearAuthDeadline()
      this.deps.clearAllPendingPunchTimers()
      this.ws = null
      this.relayQuotaExhausted = false
      if (this.wsHadOpen) this.wsClosedAfterOpen = true
      this.connEpoch += 1
      this.deps.cancelStunProbeFlight()
      this.deps.resetLossStunCooldown()
      if (this.deps.isStopped()) return
      if (this.wsReconnectable && this.gatewayState !== 'revoked' && this.gatewayState !== 'unconfigured') {
        this.gatewayState = 'offline'
        this.scheduleReconnect()
      }
    })
    client.on('error', (err) => {
      this.deps.log(`peer engine: gateway ws error: ${err.message}`)
      try { this.deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_handshake_failed' }) } catch {}
    })
  }

  announceSelfName = (name: string): void => {
    if (this.deps.isStopped()) return
    const trimmed = typeof name === 'string' ? name.trim().slice(0, 64) : ''
    if (trimmed === '') return
    if (this.gatewayState === 'authorized' || this.gatewayState === 'pending-approval') {
      this.sendControl({ type: 'rename', name: trimmed })
    }
  }

  reconnectIfIdle = (): void => {
    if (!this.deps.isStopped() && this.ws === null && readPeerNetwork(this.deps.stateFile) !== undefined && (this.gatewayState === 'paused' || this.gatewayState === 'offline')) {
      this.wsAttempt = 0
      this.wsReconnectable = true
      this.connectWs()
    }
  }

  isWsOpen = (): boolean => this.ws !== null && this.ws.state === 'open'

  getGatewayState = (): PeerGatewayState => this.gatewayState

  setGatewayState = (next: PeerGatewayState): void => { this.gatewayState = next }

  getNetworkId = (): string | null => this.networkId

  setNetworkId = (id: string | null): void => { this.networkId = id }

  getDeniedReason = (): string | null => this.deniedReason

  setDeniedReason = (reason: string | null): void => { this.deniedReason = reason }

  getPauseReason = (): 'member' | 'quota' | null => this.pauseReason

  getRelayQuotaExhausted = (): boolean => this.relayQuotaExhausted

  getMaxPeers = (): number | null => this.maxPeers

  getCapFromGateway = (): number | null => this.capFromGateway

  setCapFromGateway = (cap: number | null): void => { this.capFromGateway = cap }

  getForceRelay = (): boolean => this.forceRelayFromGateway

  getConnEpoch = (): number => this.connEpoch

  getSelfWsReanchorEpoch = (): number => this.selfWsReanchorEpoch

  isSelfWsResumed = (): boolean => this.selfWsResumed

  hasReceivedWelcome = (): boolean => this.receivedWelcome

  getGatewayVersion = (): string | null => this.gatewayVersionFromGateway

  getRecommendedPluginVersion = (): string | null => this.recommendedPluginVersionFromGateway

  getGatewayWireCompatLevel = (): number | null => this.gatewayWireCompatLevel

  setPendingJoinPermit = (permit: string | undefined): void => { this.pendingJoinPermit = permit }

  prepareForConnect = (nextNetworkId: string, nextCap: number | null): void => {
    this.capFromGateway = nextCap
    this.networkId = nextNetworkId
    this.wsReconnectable = true
    this.wsAttempt = 0
  }

  resetSessionState = (): void => {
    this.pendingJoinPermit = undefined
    this.pauseReason = null
    this.relayQuotaExhausted = false
    this.clearAuthDeadline()
    if (this.wsReconnectTimer !== null) {
      this.deps.clock.clearTimeout(this.wsReconnectTimer)
      this.wsReconnectTimer = null
    }
    if (this.incompatibleRetryTimer !== null) {
      this.deps.clock.clearTimeout(this.incompatibleRetryTimer)
      this.incompatibleRetryTimer = null
    }
    this.wsReconnectable = false
    this.wsHadOpen = false
    this.wsClosedAfterOpen = false
    this.selfWsReanchorEpoch = 0
    this.selfContinuityId = null
    this.selfWsResumed = false
    try { this.ws?.close() } catch {}
    this.ws = null
    this.connEpoch += 1
    this.maxPeers = null
    this.deniedReason = null
    this.receivedWelcome = false
    this.gatewayVersionFromGateway = null
    this.recommendedPluginVersionFromGateway = null
    this.gatewayWireCompatLevel = null
    this.forceRelayFromGateway = false
  }

  stop = (): void => {
    this.clearAuthDeadline()
    this.deniedReason = null
    this.pauseReason = null
    this.relayQuotaExhausted = false
    if (this.wsReconnectTimer !== null) {
      this.deps.clock.clearTimeout(this.wsReconnectTimer)
      this.wsReconnectTimer = null
    }
    if (this.incompatibleRetryTimer !== null) {
      this.deps.clock.clearTimeout(this.incompatibleRetryTimer)
      this.incompatibleRetryTimer = null
    }
    try { this.ws?.close() } catch {}
    this.ws = null
    this.gatewayState = 'unconfigured'
  }
}

export function createPeerControlChannel(deps: PeerControlChannelDeps): PeerControlChannel {
  return new PeerControlChannelImpl(deps)
}
