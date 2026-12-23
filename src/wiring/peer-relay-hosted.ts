/**
 * Stage 3 wiring: Relay pool assembly, PeerEngine initialization, Hosted PWA
 * binding (official & self-hosted managers, splice client, direct bridge),
 * session inventory slot tracking, and pool/peer disposal.
 */

import { join } from 'node:path'
import { readFileConfig, resolveConfig, unwrapVolatile } from '../config.js'
import { computeFingerprints } from '../fingerprint.js'
import { HostedDirectBridge } from '../hosted-pwa/direct-bridge.js'
import type { HostedPwaGuidance } from '../hosted-pwa/guidance.js'
import { HostedPwaManager, isOfficialGatewayOrigin } from '../hosted-pwa/manager.js'
import { HostedSpliceClient } from '../hosted-pwa/splice-client.js'
import type { InterceptHandle, SessionInventorySlot } from '../intercept.js'
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js'
import { createPeerEngine, type PeerEngine } from '../peer/engine.js'
import { sanitizeConsoleOrigin } from '../peer/version-sync.js'
import { compareBridges, type BridgeStatus } from '../plugin-bridge.js'
import type { RelayClient } from '../relay-client.js'
import { createRelayPool, type RelayPool } from '../relay-pool.js'
import { ensurePeerIdentity, readPeerNetwork } from '../state-store.js'
import type { RuntimeStageContext } from './runtime-context.js'

export interface PeerRelayHostedOptions {
  getInterceptHandle: () => InterceptHandle | undefined
  setClientRelayPool: (pool: RelayPool | undefined) => void
  getClientRelayPool: () => RelayPool | undefined
  setLivePeerEngine: (engine: PeerEngine | undefined) => void
  getLivePeerEngine: () => PeerEngine | undefined
  /**
   * Factory creating the `getIceServers` callback for `HostedDirectBridge`,
   * parameterized by the stage's `activeHostedManager` lookup.
   */
  createGetIceServers: (
    activeHostedManager: () => HostedPwaManager | undefined,
  ) => () => NonNullable<NonNullable<HostedPwaManager['assignment']>['iceServers']>
}

export interface PeerRelayHostedStageResult {
  clientStateFile: string
  relayPool: RelayPool
  peerEngine: PeerEngine | undefined
  peerIdentityError: string | undefined
  hostedSplice: HostedSpliceClient | undefined
  hostedManager: HostedPwaManager | undefined
  selfHostedManager: HostedPwaManager | undefined
  hostedDirectBridge: HostedDirectBridge | undefined
  maxServersCap: () => number
  syncPeerGatewayControl: () => void
  activeHostedManager: () => HostedPwaManager | undefined
  pluginBridgeStatusFor: (serverId: string | undefined, client: RelayClient) => BridgeStatus[]
  knownRealIds: ReadonlySet<string>
  createSessionInventorySlot: (serverId?: string) => SessionInventorySlot
  knownRealIdsForServer: (serverId: string) => ReadonlySet<string>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Stage 3 (connects role): assemble the relay pool, peer engine, hosted PWA
 * managers / splice / direct bridge, session inventory slots, and disposal.
 */
export function initPeerRelayAndHosted(
  rt: RuntimeStageContext,
  options: PeerRelayHostedOptions,
): PeerRelayHostedStageResult {
  const { ctx, config, home, ring, logWarn, effective, telemetryClient, resolveActiveLang } = rt
  const row = config

  const legacyCredentials = (): { serverUrl?: string; deviceToken?: string } | undefined => {
    const url = unwrapVolatile(row.serverUrl)
    const token = unwrapVolatile(row.deviceToken)
    const serverUrl = typeof url === 'string' && url.trim() !== '' ? url : undefined
    const deviceToken = typeof token === 'string' && token !== '' ? token : undefined
    return serverUrl === undefined && deviceToken === undefined ? undefined : { serverUrl, deviceToken }
  }

  const clientStateFile = join(home, 'zen-remote-state.json')
  const maxServersCap = (): number => resolveConfig(config, readFileConfig(), process.env).values.maxServers
  const maxServersSource = (): ReturnType<typeof resolveConfig>['sources']['maxServers'] =>
    resolveConfig(config, readFileConfig(), process.env).sources.maxServers
  const peerNetworkCap = (): number | undefined =>
    effective.values.role === 'peer' ? readPeerNetwork(clientStateFile)?.maxPeersFromGateway : undefined

  const poolRingStates = new Map<string, string>()
  const relayPool = createRelayPool({
    stateFile: clientStateFile,
    legacySource: legacyCredentials,
    skipPersistedServers: effective.values.role === 'peer',
    getMaxServers: maxServersCap,
    getMaxServersSource: maxServersSource,
    getPeerNetworkCap: peerNetworkCap,
    computeOwnFingerprints: () => computeFingerprints(ctx),
    onStateChange: ({ entryId, serverId, state, lastError }) => {
      if (poolRingStates.get(entryId) !== state) {
        poolRingStates.set(entryId, state)
        if (state === 'online') ring.push('info', 'relay pool online (entry=%s server=%s)', entryId, serverId ?? '?')
        else if (state === 'offline') {
          ring.push('warn', 'relay pool offline (entry=%s code=%s)', entryId, lastError ?? '?')
          if (effective.values.role === 'peer' && lastError !== undefined && lastError !== 'stopped') {
            telemetryClient.recordError({
              subsystem: 'peer_relay',
              errorCode: lastError === 'revoked' || lastError === 'auth'
                ? 'token_revoked'
                : lastError.includes('timeout')
                  ? 'timeout'
                  : 'relay_failed',
            })
          }
        }
      }
      options.getInterceptHandle()?.notePoolEvent()
    },
    onServerRemoved: ({ entryId, serverId, reason }) => {
      poolRingStates.delete(entryId)
      ring.push('info', 'relay pool server removed (entry=%s reason=%s)', entryId, reason)
      if (reason === 'virtual-offline' && serverId !== undefined) {
        options.getInterceptHandle()?.notePoolEvent({ transientOfflineServerId: serverId })
      } else if (serverId !== undefined) {
        options.getInterceptHandle()?.notePoolEvent({ removedServerId: serverId })
      } else {
        options.getInterceptHandle()?.notePoolEvent()
      }
    },
  })
  options.setClientRelayPool(relayPool)

  let peerIdentityError: string | undefined
  let hostedSplice: HostedSpliceClient | undefined
  let hostedManager: HostedPwaManager | undefined
  let selfHostedManager: HostedPwaManager | undefined
  let hostedDirectBridge: HostedDirectBridge | undefined
  let peerRowDisposed = false

  const syncPeerGatewayControl = (): void => {
    if (peerRowDisposed || effective.values.role !== 'peer') return
    const currentValues = resolveConfig(config, readFileConfig(), process.env).values
    const curOrigin = peerEngine?.hostedContext?.().gatewayOrigin ?? readPeerNetwork(clientStateFile)?.gatewayHttpOrigin ?? null
    const isOfficialNow = isOfficialGatewayOrigin(curOrigin, OFFICIAL_PAIRING_ORIGIN)
    const selfHostedReadyNow = !isOfficialNow && rt.currentHostedGuidance?.status === 'ready'
    if (isOfficialNow || selfHostedReadyNow || rt.hasExplicitLocalIngress(currentValues)) {
      rt.gatewayControl?.ensureStarted({ hosted: isOfficialNow || selfHostedReadyNow })
    } else {
      rt.gatewayControl?.stop()
    }
  }

  const activeHostedManager = (): HostedPwaManager | undefined => {
    const curOrigin = peerEngine?.hostedContext?.().gatewayOrigin ?? readPeerNetwork(clientStateFile)?.gatewayHttpOrigin ?? null
    return isOfficialGatewayOrigin(curOrigin, OFFICIAL_PAIRING_ORIGIN) ? hostedManager : selfHostedManager
  }

  const applySelfHostedGuidance = (guidance: HostedPwaGuidance | null): void => {
    if (peerRowDisposed) return
    const curOrigin = peerEngine?.hostedContext?.().gatewayOrigin ?? readPeerNetwork(clientStateFile)?.gatewayHttpOrigin ?? null
    if (curOrigin === null || isOfficialGatewayOrigin(curOrigin, OFFICIAL_PAIRING_ORIGIN)) {
      rt.currentHostedGuidance = null
      return
    }
    const wasReady = rt.currentHostedGuidance?.status === 'ready'
    rt.currentHostedGuidance = guidance === null
      ? null
      : {
          ...guidance,
          gatewayConsoleUrl: sanitizeConsoleOrigin(curOrigin),
        }
    const nextReady = guidance !== null && guidance.status === 'ready'
    if (nextReady) {
      if (!wasReady) hostedSplice?.reset()
      syncPeerGatewayControl()
      selfHostedManager?.start()
      return
    }
    selfHostedManager?.stop()
    if (wasReady) hostedSplice?.reset()
    syncPeerGatewayControl()
  }

  const peerEngine: PeerEngine | undefined = effective.values.role === 'peer'
    ? (() => {
        try {
          const peerIdentity = ensurePeerIdentity(clientStateFile)
          const engine = createPeerEngine({
            stateFile: clientStateFile,
            identity: peerIdentity,
            relayPool,
            relayHandler: () => rt.servingRelayHandler,
            relaySecret: () => rt.servingRelaySecret ?? '',
            serverName: () => resolveConfig(config, readFileConfig(), process.env).values.serverName,
            pluginVersion: () => rt.pluginVersion,
            recommendedGatewayVersion: () => rt.recommendedGatewayVersion,
            edgeRelayOrigin: OFFICIAL_PAIRING_ORIGIN,
            onHostedFrame: (bytes) => { hostedSplice?.handleFrame(bytes) },
            onHostedReceiveReady: () => {
              const curOrigin = engine.hostedContext?.().gatewayOrigin ?? null
              if (!isOfficialGatewayOrigin(curOrigin, OFFICIAL_PAIRING_ORIGIN)) {
                hostedManager?.stop()
                void hostedManager?.clearLocalRoute().catch(() => {})
                hostedSplice?.reset()
                return
              }
              hostedSplice?.reset()
              rt.gatewayControl?.ensureStarted({ hosted: true })
              hostedManager?.start()
              void hostedManager?.syncOnce().catch(() => {})
            },
            onHostedGuidance: (guidance) => {
              if (peerRowDisposed) return
              applySelfHostedGuidance(guidance)
              if (guidance !== null && guidance.status === 'ready' && rt.currentHostedGuidance !== null) {
                void selfHostedManager?.syncNow().catch(() => {})
              }
            },
            onHostedUpdated: () => {
              if (peerRowDisposed) return
              const mgr = activeHostedManager()
              const curOrigin = engine.hostedContext?.().gatewayOrigin ?? null
              if (curOrigin === null || mgr === undefined) return
              void mgr.syncNow().catch(() => {})
            },
            onLeave: () => {
              rt.currentHostedGuidance = null
              hostedManager?.stop()
              selfHostedManager?.stop()
              void hostedManager?.clearLocalRoute().catch(() => {})
              void selfHostedManager?.clearLocalRoute().catch(() => {})
              hostedSplice?.reset()
              syncPeerGatewayControl()
            },
            onTelemetryError: (ev) => {
              telemetryClient.recordError(ev)
            },
            log: (line) => { ring.push('info', 'peer: %s', line) },
            debug: (line) => { ring.push('debug', 'peer: %s', line) },
          })
          hostedSplice = new HostedSpliceClient({
            getHostedPort: () => rt.servingHostedPort?.() ?? null,
            getHostedSecret: () => rt.servingHostedSecret ?? '',
            sendFrame: (buf) => engine.sendHostedFrame?.(buf) ?? false,
            onLog: (line) => {
              ring.push('warn', 'hosted-splice: %s', line)
              if (/fail|error|timeout/iu.test(line)) {
                telemetryClient.recordError({ subsystem: 'hosted_pwa', errorCode: 'hosted_splice_failed' })
              }
            },
          })
          hostedManager = new HostedPwaManager({
            dshHome: home,
            identity: peerIdentity,
            getContext: () => engine.hostedContext?.() ?? { gatewayOrigin: null, networkId: null, relayId: null, generation: undefined },
            getLocalGatewayPort: () => rt.servingHostedGatewayPort?.() ?? null,
            getHostedSecret: () => rt.servingHostedSecret ?? '',
            allowedGatewayOrigin: OFFICIAL_PAIRING_ORIGIN,
            locale: resolveActiveLang,
            onLog: (line) => {
              ring.push('warn', 'hosted-manager: %s', line)
              if (/cert/iu.test(line)) {
                telemetryClient.recordError({ subsystem: 'hosted_pwa', errorCode: 'hosted_cert_failed' })
              } else if (/fail|error|unavailable/iu.test(line)) {
                telemetryClient.recordError({ subsystem: 'hosted_pwa', errorCode: 'gateway_unavailable' })
              }
            },
          })
          selfHostedManager = new HostedPwaManager({
            dshHome: home,
            identity: peerIdentity,
            getContext: () => engine.hostedContext?.() ?? { gatewayOrigin: null, networkId: null, relayId: null, generation: undefined },
            getLocalGatewayPort: () => rt.servingHostedGatewayPort?.() ?? null,
            getHostedSecret: () => rt.servingHostedSecret ?? '',
            allowedModes: ['gateway-tls'],
            locale: resolveActiveLang,
            onGuidance: (guidance) => {
              applySelfHostedGuidance(guidance)
            },
            onLog: (line) => {
              ring.push('warn', 'self-hosted-manager: %s', line)
              if (/cert/iu.test(line)) {
                telemetryClient.recordError({ subsystem: 'hosted_pwa', errorCode: 'hosted_cert_failed' })
              } else if (/fail|error|unavailable/iu.test(line)) {
                telemetryClient.recordError({ subsystem: 'hosted_pwa', errorCode: 'gateway_unavailable' })
              }
            },
          })
          hostedDirectBridge = new HostedDirectBridge({
            getTargetPort: () => rt.servingWebServerPort ?? resolveConfig(config, readFileConfig(), process.env).values.targetPort ?? 3080,
            getStunServers: () => activeHostedManager()?.assignment?.stunServers ?? [],
            getIceServers: options.createGetIceServers(activeHostedManager),
            onTelemetryError: (ev) => {
              telemetryClient.recordError(ev)
            },
            onLog: (line) => {
              ring.push('warn', 'hosted-direct: %s', line)
            },
          })
          rt.servingHostedGrantRedeemer = (grant, routeId) => activeHostedManager()!.redeemGrant(grant, routeId)
          rt.servingHostedDirectSignal = (body) => hostedDirectBridge!.handleSignal(body)
          rt.servingHostedDirectRevoke = (deviceId) => {
            if (deviceId) hostedDirectBridge?.revokeDevice(deviceId)
            else hostedDirectBridge?.revokeAllDevices()
          }
          rt.servingHostedVapidSubject = () => activeHostedManager()?.assignment?.vapidSubject
          return engine
        } catch (error) {
          peerIdentityError = 'state-file-unreadable'
          logWarn('dsh-zen-remote: peer identity load failed: %s', errorMessage(error))
          return undefined
        }
      })()
    : undefined

  options.setLivePeerEngine(peerEngine)
  rt.servingPeerEngine = peerEngine
  peerEngine?.resumeFromState()

  ctx.effect(() => () => {
    peerRowDisposed = true
    if (rt.servingPeerEngine === peerEngine) rt.servingPeerEngine = undefined
    rt.currentHostedGuidance = null
    hostedDirectBridge?.close()
    hostedManager?.stop()
    selfHostedManager?.stop()
    hostedSplice?.reset()
    peerEngine?.stop()
    if (options.getLivePeerEngine() === peerEngine) options.setLivePeerEngine(undefined)
    relayPool.stop()
    if (options.getClientRelayPool() === relayPool) options.setClientRelayPool(undefined)
  }, 'dsh-zen-remote: relay pool disposal')

  const pluginBridgeStatusFor = (_serverId: string | undefined, client: RelayClient): BridgeStatus[] =>
    compareBridges(rt.registry.list(), client.handshakeInfo?.plugins, client.state === 'online')

  const knownSessionShares = new Map<SessionInventorySlot, { serverId: string | undefined; ids: ReadonlySet<string> }>()
  const knownRealIds = new Set<string>()
  const rebuildKnownRealIds = (): void => {
    knownRealIds.clear()
    for (const share of knownSessionShares.values()) {
      for (const id of share.ids) knownRealIds.add(id)
    }
  }
  const createSessionInventorySlot = (serverId?: string): SessionInventorySlot => {
    const slot: SessionInventorySlot = {
      replace(ids) {
        knownSessionShares.set(slot, { serverId, ids })
        rebuildKnownRealIds()
      },
      dispose() {
        if (knownSessionShares.delete(slot)) rebuildKnownRealIds()
      },
    }
    return slot
  }
  const knownRealIdsForServer = (serverId: string): ReadonlySet<string> => {
    const out = new Set<string>()
    for (const share of knownSessionShares.values()) {
      if (share.serverId !== serverId) continue
      for (const id of share.ids) out.add(id)
    }
    return out
  }

  return {
    clientStateFile,
    relayPool,
    peerEngine,
    peerIdentityError,
    hostedSplice,
    hostedManager,
    selfHostedManager,
    hostedDirectBridge,
    maxServersCap,
    syncPeerGatewayControl,
    activeHostedManager,
    pluginBridgeStatusFor,
    knownRealIds,
    createSessionInventorySlot,
    knownRealIdsForServer,
  }
}
