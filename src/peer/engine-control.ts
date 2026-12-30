import { hostname as osHostname } from 'node:os'

import { computeJoinKeyProof, signGatewayChallenge } from './crypto.js'
import type { PeerIdentityKeyPair } from './crypto.js'
import {
  classifyRelayQuotaState,
  parseSemver,
  PEER_WIRE_COMPAT_LEVEL,
  parseRelayQuotaState,
} from './version-sync.js'
import type { RelayQuotaState } from './version-sync.js'
import {
  readPeerNetwork,
  readPeerRevokedNotice,
  writePeerNetwork,
  writePeerRevokedNotice,
} from '../state-store.js'
import { parseHostedPwaGuidance, type HostedPwaGuidance } from '../hosted-pwa/guidance.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'
import type { PeerEngineOptions, PeerGatewayState } from './engine.js'
import { normalizeLanEndpoints, sameWelcomeStun } from './engine-stun.js'
import type { StunWatchSocket } from './engine-stun.js'
import {
  parseConnSeq,
  parseContinuityId,
  parsePeerNatType,
  parsePortDelta,
  parseStartAfterMs,
} from './engine-direct-policy.js'
import type { AnnouncePeerInfo, MemberRec } from './engine-direct-policy.js'

export interface PeerControlDispatcherDeps {
  stateFile: string
  runtimeId: string
  identity: PeerIdentityKeyPair
  clock: { now(): number }
  serverName: () => string
  pluginVersion?: () => string | undefined
  recommendedGatewayVersion?: () => string | undefined
  readNetworkInterfaces: () => NetworkInterfacesDict | null
  getNetworkId: () => string | null
  setNetworkId: (networkId: string | null) => void
  getPendingJoinPermit: () => string | undefined
  clearPendingJoinPermit: () => void
  getGatewayState: () => PeerGatewayState
  setGatewayState: (state: PeerGatewayState) => void
  setDeniedReason: (reason: string | null) => void
  setPauseReason: (reason: 'member' | 'quota' | null) => void
  getRelayQuotaExhausted: () => boolean
  setRelayQuotaExhausted: (exhausted: boolean) => void
  setRelayQuotaState?: (state: RelayQuotaState | null) => void
  getMaxPeers: () => number | null
  setMaxPeers: (maxPeers: number | null) => void
  getCapFromGateway: () => number | null
  setCapFromGateway: (cap: number | null) => void
  isForceRelay: () => boolean
  setForceRelay: (forceRelay: boolean) => void
  setHasReceivedWelcome: (received: boolean) => void
  setGatewayVersionFromGateway: (ver: string | null) => void
  setRecommendedPluginVersionFromGateway: (ver: string | null) => void
  setGatewayWireCompatLevel: (level: number | null) => void
  setGatewayMaxRelayFrameBytes: (bytes: number) => void
  syncMuxRelayFrameLimit: () => void
  isEdgeRelayEnabled: () => boolean
  handleEdgeRelay: (message: Record<string, unknown>) => boolean
  resetEdgeRelay: () => void
  getMembers: () => ReadonlyMap<string, MemberRec>
  getLanEndpoints: () => string[]
  sendControl: (message: Record<string, unknown>) => boolean
  getActiveWs: () => StunWatchSocket | null
  onWelcomeAccepted: (status: 'authorized' | 'pending' | 'mismatch' | 'paused', continuityId: string | null) => void
  emitConnectedMetric: () => void
  clearSelfContinuity: () => void
  clearAuthDeadline: () => void
  setWsReconnectable: (reconnectable: boolean) => void
  closeCurrentWs: () => void
  scheduleIncompatibleRetry: () => void
  recordClockSkew: () => number
  bumpConnEpoch: () => number
  getWelcomeStun: () => unknown
  setWelcomeStun: (stun: unknown) => boolean
  probeStunOnce: (welcomeStun: unknown) => void
  cancelStunFlight: () => void
  invalidateStunProbedEpoch: () => void
  clearLossStunCooldown: () => void
  markReportedLanEndpoints: (endpoints: readonly string[]) => void
  syncSelfLanKey: (prefetched?: NetworkInterfacesDict | null, opts?: { triggerRepunch?: boolean }) => boolean
  syncReportedLanEndpoints: (prefetched?: NetworkInterfacesDict | null) => boolean
  startAddressWatch: (activeWs: StunWatchSocket | null, isCurrentWs: () => boolean, initialNets: NetworkInterfacesDict | null) => void
  stopAddressWatch: () => void
  applyGatewayNatUpdate: (nextNat: unknown) => void
  clearNatType: () => void
  clearAllPendingPunchTimers: () => void
  clearGoneGrace: (nodeId: string) => void
  armGoneGrace: (nodeId: string) => void
  announcePeer: (info: AnnouncePeerInfo) => void
  memberGone: (nodeId: string, transient?: boolean) => void
  scheduleDelayedPunchCoordinate: (peerId: string, payload: AnnouncePeerInfo, delayMs: number) => void
  switchAllPeersToRelay: () => void
  repunchEligiblePeers: (opts?: { resetHold?: boolean; logPunch?: boolean; excludeNodeId?: string }) => void
  applyGatewayPeerTuning: (raw: unknown) => void
  armPathReport: () => void
  schedulePathReport: () => void
  armEdgeHealth: () => void
  refreshMounts: () => void
  clearOfflinePeers: (unmountFromPool: boolean) => void
  setMuxPeerName: (nodeId: string, name: string) => void
  updateVirtualName: (nodeId: string, name: string) => void
  resetActiveSession: () => void
  onHostedGuidance?: (guidance: HostedPwaGuidance | null) => void
  onHostedUpdated?: () => void
  onTelemetryError?: PeerEngineOptions['onTelemetryError']
  log: (line: string) => void
}

export interface PeerControlDispatcher {
  handleControl(message: Record<string, unknown>): void
}

const TRANSIENT_DENIED_REASONS = new Set([
  'gateway storage unavailable',
  'timestamp out of range',
  'admission changed',
])

export function createPeerControlDispatcher(deps: PeerControlDispatcherDeps): PeerControlDispatcher {
  const clearRelayQuota = (): void => {
    deps.setRelayQuotaExhausted(false)
    deps.setRelayQuotaState?.(null)
  }

  const quotaAllowedOriginsFromMessage = (message: Record<string, unknown>): string[] | undefined => {
    const origins: string[] = []
    for (const key of ['gatewayOrigin', 'gatewayConsoleUrl']) {
      const value = message[key]
      if (typeof value === 'string' && value.trim() !== '') origins.push(value)
    }
    const list = message['relayQuotaActionOrigins']
    if (Array.isArray(list)) {
      for (const value of list) {
        if (typeof value === 'string' && value.trim() !== '') origins.push(value)
      }
    }
    return origins.length > 0 ? origins : undefined
  }

  const applyRelayQuotaMessage = (
    message: Record<string, unknown>,
    opts: { acceptExhausted: boolean; acceptRelayQuotaExhausted: boolean },
  ): void => {
    const parsedRaw = parseRelayQuotaState(
      message['quotaState'],
      quotaAllowedOriginsFromMessage(message),
    )
    const exhaustedFlag = (opts.acceptExhausted && message['exhausted'] === true)
      || (opts.acceptRelayQuotaExhausted && message['relayQuotaExhausted'] === true)
    const setExhaustedWithTelemetry = (nextExhausted: boolean): void => {
      if (nextExhausted && !deps.getRelayQuotaExhausted()) {
        try { deps.onTelemetryError?.({ subsystem: 'peer_relay', errorCode: 'quota_exceeded' }) } catch {}
      }
      deps.setRelayQuotaExhausted(nextExhausted)
    }
    if (parsedRaw === null) {
      setExhaustedWithTelemetry(exhaustedFlag)
      deps.setRelayQuotaState?.(null)
      return
    }
    const classified = classifyRelayQuotaState(parsedRaw, exhaustedFlag)
    if (classified.level === 'ok') {
      clearRelayQuota()
      return
    }
    setExhaustedWithTelemetry(classified.hardStop)
    deps.setRelayQuotaState?.(classified.state)
  }

  const handleChallenge = (message: Record<string, unknown>): void => {
    const net = readPeerNetwork(deps.stateFile)
    const challengeHex = message['challengeHex']
    if (net === undefined || typeof challengeHex !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(challengeHex)) return
    const timestamp = deps.clock.now()
    const selfPluginVer = parseSemver(deps.pluginVersion?.())?.normalized
    const recGwVer = parseSemver(deps.recommendedGatewayVersion?.())?.normalized
    const lanEndpoints = normalizeLanEndpoints(deps.getLanEndpoints())
    const pendingJoinPermit = deps.getPendingJoinPermit()
    const sent = deps.sendControl({
      type: 'auth',
      networkId: net.networkId,
      nodeId: deps.identity.nodeId,
      publicKeyHex: deps.identity.publicKeyHex,
      name: deps.serverName(),
      lanEndpoints,
      pauseHold: true,
      relayEdgeVersion: 1,
      reconnect: net.everAdmitted === true,
      wireCompatLevel: PEER_WIRE_COMPAT_LEVEL,
      ...(selfPluginVer !== undefined ? { pluginVersion: selfPluginVer } : {}),
      ...(recGwVer !== undefined ? { recommendedGatewayVersion: recGwVer } : {}),
      timestamp,
      signatureHex: signGatewayChallenge({
        privateKeyHex: deps.identity.privateKeyHex,
        publicKeyHex: deps.identity.publicKeyHex,
        challengeHex,
        networkId: net.networkId,
        nodeId: deps.identity.nodeId,
        timestamp,
        ...(message['peerReconnectVersion'] === 1 ? { runtimeId: deps.runtimeId } : {}),
      }),
      ...(message['peerReconnectVersion'] === 1 ? { runtimeId: deps.runtimeId } : {}),
      ...(net.joinKey !== undefined
        ? { joinKeyProofHex: computeJoinKeyProof({ joinKey: net.joinKey, challengeHex, networkId: net.networkId, nodeId: deps.identity.nodeId }) }
        : {}),
      ...(pendingJoinPermit !== undefined ? { joinPermit: pendingJoinPermit } : {}),
    })
    if (sent) deps.markReportedLanEndpoints(lanEndpoints)
  }

  /** Welcome step 1: validate status, invalidate stale probes, update auth/version/cap metadata and persisted state. */
  const updateWelcomeAuthMetadata = (
    message: Record<string, unknown>,
    status: 'authorized' | 'pending' | 'mismatch' | 'paused',
  ): { continuity: string | null } => {
    const nextAuthorized = status === 'authorized'
    const nextForceRelay = message['forceRelay'] === true
    const nextStun = message['stun'] ?? null
    const authorizationChanged = nextAuthorized !== (deps.getGatewayState() === 'authorized')
    const forceRelayChanged = nextAuthorized && nextForceRelay !== deps.isForceRelay()
    const stunChanged = !sameWelcomeStun(nextStun, deps.getWelcomeStun())
    // A welcome may re-announce forceRelay, authorization, or STUN ports on
    // the same connection; any such change invalidates an in-flight probe.
    if (authorizationChanged || forceRelayChanged || stunChanged) deps.cancelStunFlight()
    if (stunChanged) deps.invalidateStunProbedEpoch()
    deps.clearAllPendingPunchTimers()
    deps.clearPendingJoinPermit()
    if (!deps.isEdgeRelayEnabled() || deps.getGatewayState() !== 'authorized' || status !== 'authorized') {
      deps.resetEdgeRelay()
    }
    const continuity = status === 'authorized' ? parseContinuityId(message['continuityId']) : null
    deps.onWelcomeAccepted(status, continuity)
    deps.setDeniedReason(null)
    deps.setHasReceivedWelcome(true)
    deps.setGatewayVersionFromGateway(parseSemver(message['gatewayVersion'])?.normalized ?? null)
    deps.setRecommendedPluginVersionFromGateway(parseSemver(message['recommendedPluginVersion'])?.normalized ?? null)
    deps.setGatewayWireCompatLevel(
      typeof message['wireCompatLevel'] === 'number' && Number.isInteger(message['wireCompatLevel'])
        ? (message['wireCompatLevel'] as number)
        : null,
    )
    const announcedCap = message['maxPeers']
    const validCap =
      typeof announcedCap === 'number' && Number.isSafeInteger(announcedCap) && announcedCap >= 2
        ? announcedCap
        : undefined
    if (validCap !== undefined) deps.setMaxPeers(validCap)
    const announcedRtt = message['peerDirectMaxRttMs']
    const validRtt =
      typeof announcedRtt === 'number' && Number.isSafeInteger(announcedRtt) && announcedRtt >= 0 && announcedRtt <= 10_000
        ? announcedRtt
        : undefined
    if (validRtt !== undefined) deps.setCapFromGateway(validRtt)
    const markAdmitted = status === 'authorized' || status === 'paused'
    const net = readPeerNetwork(deps.stateFile)
    if (net !== undefined) {
      const needCap = validCap !== undefined && net.maxPeersFromGateway !== validCap
      const needRtt = validRtt !== undefined && net.peerDirectMaxRttMsFromGateway !== validRtt
      const needAdmit = markAdmitted && net.everAdmitted !== true
      if (needCap || needRtt || needAdmit) {
        writePeerNetwork(deps.stateFile, {
          ...net,
          ...(validCap !== undefined ? { maxPeersFromGateway: validCap } : {}),
          ...(validRtt !== undefined ? { peerDirectMaxRttMsFromGateway: validRtt } : {}),
          ...(markAdmitted ? { everAdmitted: true } : {}),
        })
      }
    }
    if (markAdmitted && readPeerRevokedNotice(deps.stateFile) !== undefined) {
      writePeerRevokedNotice(deps.stateFile, undefined)
    }
    return { continuity }
  }

  /** Welcome step 2 (authorized): arm address watch, apply gateway relay/tuning flags, reconcile live vs departed members with gone-grace. */
  const reconcileWelcomeMembers = (
    message: Record<string, unknown>,
    continuity: string | null,
  ): void => {
    const activeWs = deps.getActiveWs()
    const initialNets = deps.readNetworkInterfaces()
    deps.startAddressWatch(continuity !== null ? activeWs : null, () => deps.getActiveWs() === activeWs, initialNets)
    deps.setGatewayState('authorized')
    deps.emitConnectedMetric()
    deps.setDeniedReason(null)
    deps.setPauseReason(null)
    applyRelayQuotaMessage(message, { acceptExhausted: true, acceptRelayQuotaExhausted: true })
    const forceRelay = message['forceRelay'] === true
    deps.setForceRelay(forceRelay)
    if (forceRelay) deps.switchAllPeersToRelay()
    const rawFrameLimit = message['maxRelayFrameBytes']
    deps.setGatewayMaxRelayFrameBytes(
      typeof rawFrameLimit === 'number' && Number.isInteger(rawFrameLimit) && rawFrameLimit >= 1200
        ? rawFrameLimit
        : 1200,
    )
    deps.syncMuxRelayFrameLimit()
    deps.setWelcomeStun(message['stun'] ?? null)
    deps.applyGatewayPeerTuning(message['peerTuning'])
    // Reconcile membership/endpoints first: announcePeer below drives
    // punching for the live peers only, never stale members.
    deps.syncSelfLanKey(initialNets, { triggerRepunch: false })
    deps.syncReportedLanEndpoints(initialNets)
    const livePeerIds = new Set<string>()
    for (const peer of Array.isArray(message['peers']) ? (message['peers'] as Array<Record<string, unknown>>) : []) {
      if (typeof peer?.nodeId !== 'string' || typeof peer?.publicKeyHex !== 'string') continue
      const pid = peer.nodeId.toLowerCase()
      livePeerIds.add(pid)
      const peerNat = parsePeerNatType(peer.natType)
      const peerDelta = parsePortDelta(peer.portDelta)
      deps.announcePeer({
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
        startPunch: !forceRelay,
        deferMount: true,
        prefetchedNets: initialNets,
      })
    }
    const members = deps.getMembers()
    for (const existingId of [...members.keys()]) {
      if (livePeerIds.has(existingId)) {
        deps.clearGoneGrace(existingId)
        continue
      }
      const existing = members.get(existingId)
      if (existing !== undefined && (existing.directActive || existing.path === 'lan' || existing.path === 'p2p')) {
        deps.armGoneGrace(existingId)
      } else {
        deps.memberGone(existingId)
      }
    }
    deps.refreshMounts()
  }

  /** Welcome step 3 (authorized): start STUN probe, path reporting, edge health loop, and hosted PWA guidance. */
  const startWelcomeProbesAndReporting = (message: Record<string, unknown>): void => {
    if (!deps.isForceRelay()) {
      deps.probeStunOnce(message['stun'])
    }
    deps.armPathReport()
    deps.armEdgeHealth()
    deps.schedulePathReport()
    deps.onHostedGuidance?.(parseHostedPwaGuidance(message['hostedPwa']))
  }

  const handleWelcome = (message: Record<string, unknown>): void => {
    const status = message['status']
    if (status !== 'authorized' && status !== 'pending' && status !== 'mismatch' && status !== 'paused') return
    const { continuity } = updateWelcomeAuthMetadata(message, status)
    if (status === 'authorized') {
      reconcileWelcomeMembers(message, continuity)
      startWelcomeProbesAndReporting(message)
      return
    }
    deps.onHostedGuidance?.(null)
    for (const existingId of [...deps.getMembers().keys()]) deps.memberGone(existingId)
    if (status === 'pending') {
      deps.setPauseReason(null)
      clearRelayQuota()
      deps.setGatewayState('pending-approval')
    } else if (status === 'mismatch') {
      deps.setPauseReason(null)
      clearRelayQuota()
      deps.setGatewayState('mismatch')
    } else {
      deps.setPauseReason(message['pauseReason'] === 'quota' ? 'quota' : 'member')
      clearRelayQuota()
      deps.setGatewayState('paused')
    }
  }

  const handleAuthOk = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized') return
    const hasQuotaField = message['quotaState'] !== undefined
      || message['relayQuotaExhausted'] !== undefined
      || message['exhausted'] !== undefined
    if (!hasQuotaField) return
    applyRelayQuotaMessage(message, { acceptExhausted: true, acceptRelayQuotaExhausted: true })
  }

  const handleHostedPwaUpdated = (): void => {
    if (deps.getGatewayState() !== 'authorized') return
    deps.onHostedUpdated?.()
  }

  const handleEdgeRelayControl = (message: Record<string, unknown>): void => {
    if (!deps.isEdgeRelayEnabled() || deps.getGatewayState() !== 'authorized') return
    deps.handleEdgeRelay(message)
  }

  const handleNatUpdated = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized' || deps.isForceRelay()) return
    deps.applyGatewayNatUpdate(message['natType'])
  }

  const handleDenied = (message: Record<string, unknown>): void => {
    deps.clearAuthDeadline()
    deps.clearAllPendingPunchTimers()
    deps.cancelStunFlight()
    deps.clearLossStunCooldown()
    // 拒绝在握手前后都可能到达（挂起时被踢 / 入网后被暂停）——必须在
    // authorized 闸之前处理，否则挂在 connecting/pending 的连接会把拒绝
    // 静默吞掉，永远停在旧状态；同时卸载全部已挂载的远端工作区。
    const reason = typeof message['reason'] === 'string' ? message['reason'] : ''
    if (reason.startsWith('version-incompatible:')) {
      deps.setDeniedReason(reason)
      deps.setWsReconnectable(false)
      deps.setGatewayState('incompatible')
      const gwVer = parseSemver(message['gatewayVersion'])?.normalized ?? null
      if (gwVer !== null) deps.setGatewayVersionFromGateway(gwVer)
      for (const existingId of [...deps.getMembers().keys()]) deps.memberGone(existingId, false)
      deps.clearOfflinePeers(true)
      deps.log(`peer engine: gateway version incompatible (${reason}) — retrying in 5m`)
      try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'version_incompatible' }) } catch {}
      deps.scheduleIncompatibleRetry()
      deps.closeCurrentWs()
      return
    }
    if (reason.includes('paused')) {
      deps.setDeniedReason(reason !== '' ? reason : null)
      deps.setPauseReason(/quota|suspended|entitlement/i.test(reason) ? 'quota' : 'member')
      clearRelayQuota()
      deps.setWsReconnectable(false)
      deps.setGatewayState('paused')
      for (const existingId of [...deps.getMembers().keys()]) deps.memberGone(existingId)
      deps.log(`peer engine: gateway paused (${reason})`)
      deps.closeCurrentWs()
      return
    }
    if (TRANSIENT_DENIED_REASONS.has(reason)) {
      deps.setDeniedReason(reason)
      deps.setWsReconnectable(true)
      deps.setGatewayState('offline')
      if (reason === 'timestamp out of range') {
        const streak = deps.recordClockSkew()
        if (streak === 1) {
          try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_clock_skew' }) } catch {}
        }
      }
      for (const existingId of [...deps.getMembers().keys()]) deps.memberGone(existingId)
      deps.log(`peer engine: gateway transient denial (${reason}) — retaining credentials for retry`)
      deps.closeCurrentWs()
      return
    }
    // PAS-3：区分“从未入网首次遭拒”与“已入网后遭撤销/移除”：
    // 两者都要断开全部对端并清除本地 peerNetwork 凭据防重启复活，但仅后者写入
    // 非凭据的撤销横幅供设置页/向导提示（“设备 xxx 网关已撤销授权”）。
    const prevNet = readPeerNetwork(deps.stateFile)
    const gwState = deps.getGatewayState()
    const wasAdmitted =
      prevNet?.everAdmitted === true ||
      gwState === 'authorized' ||
      gwState === 'paused' ||
      gwState === 'mismatch'
    if (wasAdmitted) {
      const deviceName = deps.serverName().trim() || osHostname().trim() || deps.identity.nodeId
      writePeerRevokedNotice(deps.stateFile, {
        deviceName,
        gatewayHost: prevNet?.gatewayHttpOrigin ?? '',
        networkId: prevNet?.networkId ?? deps.getNetworkId() ?? '',
        reason: reason || 'revoked',
        revokedAt: deps.clock.now(),
      })
    }
    deps.resetActiveSession()
    deps.setNetworkId(null)
    writePeerNetwork(deps.stateFile, undefined)
    deps.setDeniedReason(reason !== '' ? reason : null)
    deps.setPauseReason(null)
    clearRelayQuota()
    deps.setGatewayState('revoked')
    deps.log(`peer engine: gateway denied (${reason || 'no reason'})`)
    try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_denied' }) } catch {}
  }

  const handlePaused = (message: Record<string, unknown>): void => {
    deps.clearAllPendingPunchTimers()
    deps.clearSelfContinuity()
    deps.stopAddressWatch()
    deps.resetEdgeRelay()
    clearRelayQuota()
    if (deps.getGatewayState() !== 'authorized') return
    deps.bumpConnEpoch()
    deps.cancelStunFlight()
    deps.clearLossStunCooldown()
    deps.clearNatType()
    const pauseReason = message['pauseReason'] === 'quota' ? 'quota' : 'member'
    deps.setPauseReason(pauseReason)
    deps.setGatewayState('paused')
    for (const existingId of [...deps.getMembers().keys()]) deps.memberGone(existingId)
    deps.log(`peer engine: paused by gateway (${pauseReason}) — control connection held for resume`)
  }

  const handleRelayQuotaStatus = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized') return
    applyRelayQuotaMessage(message, { acceptExhausted: true, acceptRelayQuotaExhausted: false })
  }

  const handlePeerJoined = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized') return
    if (typeof message['nodeId'] !== 'string' || typeof message['publicKeyHex'] !== 'string') return
    const peerNat = parsePeerNatType(message['natType'])
    const peerDelta = parsePortDelta(message['portDelta'])
    deps.announcePeer({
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
      startPunch: !deps.isForceRelay(),
    })
  }

  const handlePeerRenamed = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized') return
    if (typeof message['nodeId'] !== 'string' || typeof message['name'] !== 'string') return
    const rid = (message['nodeId'] as string).toLowerCase()
    const newName = (message['name'] as string).trim()
    if (newName === '') return
    const member = deps.getMembers().get(rid)
    if (member !== undefined) {
      member.name = newName
      deps.setMuxPeerName(rid, newName)
      deps.updateVirtualName(rid, newName)
    }
  }

  const handlePeerLeftOrPaused = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized') return
    if (typeof message['nodeId'] === 'string') deps.memberGone(message['nodeId'])
    deps.refreshMounts()
  }

  const handlePunchCoordinate = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized' || deps.isForceRelay()) return
    if (typeof message['peerNodeId'] !== 'string' || typeof message['publicKeyHex'] !== 'string') return
    const peerId = (message['peerNodeId'] as string).toLowerCase()
    const ver = parseSemver(message['pluginVersion'])?.normalized
    const peerNat = parsePeerNatType(message['natType'])
    const peerDelta = parsePortDelta(message['portDelta'])
    const delayMs = parseStartAfterMs(message['startAfterMs'])
    const payload: AnnouncePeerInfo = {
      nodeId: message['peerNodeId'] as string,
      publicKeyHex: message['publicKeyHex'] as string,
      name: null,
      lanEndpoints: Array.isArray(message['lanEndpoints']) ? (message['lanEndpoints'] as string[]) : null,
      reflexiveEndpoint: typeof message['reflexiveEndpoint'] === 'string' ? message['reflexiveEndpoint'] : null,
      ...(peerNat !== undefined ? { natType: peerNat } : {}),
      ...(peerDelta !== undefined ? { portDelta: peerDelta } : {}),
      connSeq: parseConnSeq(message['connSeq']),
      ...(ver !== undefined ? { pluginVersion: ver } : {}),
      startPunch: true,
    }
    deps.scheduleDelayedPunchCoordinate(peerId, payload, delayMs)
  }

  const handleNetworkUpdated = (message: Record<string, unknown>): void => {
    if (deps.getGatewayState() !== 'authorized') return
    const networkId = deps.getNetworkId()
    if (message['networkId'] !== networkId) return
    const stunChanged = message['stun'] !== undefined && deps.setWelcomeStun(message['stun'])
    const announcedForceRelay = typeof message['forceRelay'] === 'boolean' ? (message['forceRelay'] as boolean) : undefined
    const forceRelayChanged = announcedForceRelay !== undefined && announcedForceRelay !== deps.isForceRelay()
    if (forceRelayChanged || stunChanged) deps.cancelStunFlight()
    if (stunChanged) deps.invalidateStunProbedEpoch()
    if (forceRelayChanged) {
      deps.setForceRelay(announcedForceRelay)
      if (announcedForceRelay) {
        deps.switchAllPeersToRelay()
      } else {
        deps.log('peer engine: gateway disabled forceRelay — restoring direct punch')
        deps.invalidateStunProbedEpoch()
        deps.clearLossStunCooldown()
        const welcomeStun = deps.getWelcomeStun()
        if (welcomeStun !== null) {
          deps.probeStunOnce(welcomeStun)
        }
        deps.repunchEligiblePeers({ logPunch: true })
      }
    }
    if (message['peerTuning'] !== undefined) {
      deps.applyGatewayPeerTuning(message['peerTuning'])
    }
    const announced = message['maxPeers']
    const capOk = typeof announced === 'number' && Number.isSafeInteger(announced) && announced >= 2 && announced <= 64
    const announcedRtt = message['peerDirectMaxRttMs']
    const rttOk = typeof announcedRtt === 'number' && Number.isSafeInteger(announcedRtt) && announcedRtt >= 0 && announcedRtt <= 10_000
    if (!capOk && !rttOk) return
    const capChanged = capOk && announced !== deps.getMaxPeers()
    const rttChanged = rttOk && announcedRtt !== deps.getCapFromGateway()
    if (!capChanged && !rttChanged) return
    if (capChanged) deps.setMaxPeers(announced as number)
    if (rttChanged) deps.setCapFromGateway(announcedRtt as number)
    const net = readPeerNetwork(deps.stateFile)
    if (net !== undefined && net.networkId === networkId) {
      const needCap = capChanged && net.maxPeersFromGateway !== announced
      const needRtt = rttChanged && net.peerDirectMaxRttMsFromGateway !== announcedRtt
      if (needCap || needRtt) {
        writePeerNetwork(deps.stateFile, {
          ...net,
          ...(needCap ? { maxPeersFromGateway: announced as number } : {}),
          ...(needRtt ? { peerDirectMaxRttMsFromGateway: announcedRtt as number } : {}),
        })
      }
    }
    deps.refreshMounts()
  }

  const handlers = new Map<string, (message: Record<string, unknown>) => void>([
    ['challenge', handleChallenge],
    ['welcome', handleWelcome],
    ['auth-ok', handleAuthOk],
    ['hosted-pwa-updated', handleHostedPwaUpdated],
    ['relay-catalog', handleEdgeRelayControl],
    ['relay-ticket', handleEdgeRelayControl],
    ['relay-residence', handleEdgeRelayControl],
    ['nat-updated', handleNatUpdated],
    ['denied', handleDenied],
    ['paused', handlePaused],
    ['relay-quota-status', handleRelayQuotaStatus],
    ['peer-joined', handlePeerJoined],
    ['peer-renamed', handlePeerRenamed],
    ['peer-left', handlePeerLeftOrPaused],
    ['peer-paused', handlePeerLeftOrPaused],
    ['punch-coordinate', handlePunchCoordinate],
    ['network-updated', handleNetworkUpdated],
  ])

  const handleControl = (message: Record<string, unknown>): void => {
    const type = message['type']
    if (typeof type !== 'string') return
    const handler = handlers.get(type)
    if (handler !== undefined) {
      handler(message)
      return
    }
    if (deps.isEdgeRelayEnabled() && deps.getGatewayState() === 'authorized') {
      deps.handleEdgeRelay(message)
    }
  }

  return {
    handleControl,
  }
}
