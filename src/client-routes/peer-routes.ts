import type { IncomingMessage, ServerResponse } from 'node:http'
import { isOfficialGatewayOrigin } from '../hosted-pwa/manager.js'
import { responseJson } from '../http.js'
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js'
import { buildKeylessInviteUri, isOfficialGatewayHost } from '../peer/crypto.js'
import type { PeerEngine, PeerEngineStatus, PeerMemberPath, PeerMemberState } from '../peer/engine.js'
import { PairingError } from '../peer/pairing-oauth.js'
import type { PairingOAuthClient } from '../peer/pairing-oauth.js'
import { parseRelayQuotaState, sanitizeConsoleOrigin } from '../peer/version-sync.js'
import type { RelayPool } from '../relay-pool.js'
import type { TelemetryClient } from '../telemetry/client.js'
import {
  CLIENT_PEER_DISMISS_REVOKED_ROUTE,
  CLIENT_PEER_JOIN_ROUTE,
  CLIENT_PEER_LEAVE_ROUTE,
  CLIENT_PEER_PAIRING_ROUTE,
  CLIENT_PEER_PREFIX,
  CLIENT_PEER_REPROBE_ROUTE,
  CLIENT_PEER_STATUS_ROUTE,
  CLIENT_PEER_TOGGLE_MOUNT_ROUTE,
  CLIENT_PEER_TRUST_ROUTE,
} from './constants.js'
import {
  effectiveMaxServers,
  readJsonBody,
  requireMethod,
  requireSameOriginPost,
  type FetchLike,
} from './http-helpers.js'
import { handlePeerJoinRoute, type GatewaySelectionEntry } from './peer-join.js'

export interface PeerRoutesContext {
  readonly fetchImpl: FetchLike
  readonly pool?: RelayPool
  readonly getMaxServers?: () => number
  readonly getPeerEngine?: () => PeerEngine | undefined
  readonly getPeerIdentityError?: () => string | undefined
  readonly getPeerNetwork?: () => { gatewayHttpOrigin: string; gatewayConsoleOrigin?: string | undefined; joinKey?: string | undefined } | undefined
  readonly getPeerNetworkOrigin?: () => string | undefined
  readonly officialPairingOrigin?: string | undefined
  readonly pairing: PairingOAuthClient
  readonly selectionCache: Map<string, GatewaySelectionEntry>
  readonly telemetry?: TelemetryClient | undefined
}

function peerViewPath(state: PeerMemberState, path: PeerMemberPath): 'lan' | 'p2p' | 'relay' | 'mismatch' | 'offline' {
  if (state === 'identity-mismatch') return 'mismatch'
  if (state === 'disabled') return 'offline'
  if (path === 'lan' || path === 'p2p' || path === 'relay') return path
  return 'offline'
}

/**
 * The peer/status body's `sync` object (PS-3a): five non-negative integer
 * counts derived directly from the engine snapshot and pool state — no 7×14
 * derived state/reason matrix. No pool (or a double lacking entry lookups)
 * means the field stays absent rather than guessing.
 */
function peerSyncBodyOf(status: PeerEngineStatus, pool: RelayPool | undefined): Record<string, number> | undefined {
  if (pool === undefined) return undefined
  if (typeof pool.getByEntryId !== 'function' || typeof pool.isVirtual !== 'function') return undefined
  let readyCount = 0
  let mountedCandidateCount = 0
  let candidateCount = 0
  let ignoredCount = 0
  let mismatchCount = 0
  for (const peer of status.peers) {
    if (peer.state === 'identity-mismatch') {
      mismatchCount += 1
      continue
    }
    if (peer.state === 'disabled') {
      ignoredCount += 1
      continue
    }
    candidateCount += 1
    const view = peer.mounted ? pool.getByEntryId(peer.nodeId) : undefined
    if (view === undefined || !pool.isVirtual(peer.nodeId)) continue
    mountedCandidateCount += 1
    if (view.client.state === 'online') readyCount += 1
  }
  return { readyCount, mountedCandidateCount, candidateCount, ignoredCount, mismatchCount }
}

function sanitizeQuotaAllowedOrigins(origins: readonly (string | null | undefined)[]): string[] {
  const out = new Set<string>()
  for (const origin of origins) {
    if (typeof origin !== 'string' || origin.trim() === '') continue
    try {
      const parsed = new URL(origin.trim())
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '' && parsed.origin !== 'null') {
        out.add(parsed.origin)
      }
    } catch {
    }
  }
  return [...out]
}

export function configuredConsoleOriginOf(
  status: PeerEngineStatus | undefined,
  gatewayOrigin: string | undefined,
  peerConsoleOrigin?: string | null,
): string | null {
  const candidates = [peerConsoleOrigin, status?.gatewayConsoleOrigin, gatewayOrigin]
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const sanitized = sanitizeConsoleOrigin(raw)
    if (sanitized !== null) return sanitized
  }
  return null
}

export function relayQuotaStatusFieldsOf(
  status: PeerEngineStatus,
  gatewayOrigin: string | undefined,
  consoleOrigin: string | undefined,
): Record<string, unknown> {
  const allowedOrigins = sanitizeQuotaAllowedOrigins([
    gatewayOrigin,
    consoleOrigin,
    sanitizeConsoleOrigin(gatewayOrigin ?? ''),
  ])
  const quota = parseRelayQuotaState(status.relayQuotaState, allowedOrigins)
  return {
    ...(status.relayQuotaExhausted === true ? { relayQuotaExhausted: true } : {}),
    ...(quota !== null ? { relayQuotaState: quota } : {}),
    ...(quota !== null && quota.actionUrl !== undefined && allowedOrigins.length > 0
      ? { relayQuotaActionOrigins: allowedOrigins }
      : {}),
  }
}

function peerStatusBodyOf(engine: PeerEngine, ctx: PeerRoutesContext): Record<string, unknown> {
  const status = engine.status()
  const peers = status.peers.map((peer) => ({
    nodeId: peer.nodeId,
    name: peer.name,
    mounted: peer.mounted,
    path: peerViewPath(peer.state, peer.path),
    rttMs: peer.rttMs,
    directRttMs: peer.directRttMs,
    directDemoted: peer.directDemoted,
    directDemoteReason: peer.directDemoteReason,
    ...(peer.pluginVersion !== undefined ? { pluginVersion: peer.pluginVersion } : {}),
  }))
  const peerNet = ctx.getPeerNetwork?.()
  const gatewayOrigin = peerNet?.gatewayHttpOrigin ?? ctx.getPeerNetworkOrigin?.()
  const officialOrigin = ctx.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN
  const joinedOfficialViaInvite =
    status.networkId !== null
    && peerNet !== undefined
    && isOfficialGatewayHost(peerNet.gatewayHttpOrigin, officialOrigin)
    && (!isOfficialGatewayOrigin(peerNet.gatewayHttpOrigin, officialOrigin) || peerNet.joinKey !== undefined)
  const maxServers = effectiveMaxServers(ctx.pool, ctx.getMaxServers)
  const mountedCount = status.peers.filter((peer) => peer.mounted).length
  const sync = peerSyncBodyOf(status, ctx.pool)
  const configuredConsoleUrl = configuredConsoleOriginOf(status, gatewayOrigin, peerNet?.gatewayConsoleOrigin)
  const versionSync =
    status.versionSync !== undefined
      ? {
          ...status.versionSync,
          gatewayConsoleUrl: configuredConsoleUrl,
        }
      : undefined
  const relayQuotaFields = relayQuotaStatusFieldsOf(status, gatewayOrigin, configuredConsoleUrl ?? undefined)
  return {
    configured: status.networkId !== null,
    nodeId: status.nodeId,
    gatewayState: status.gatewayState,
    ...(typeof status.deniedReason === 'string' && status.deniedReason !== '' ? { deniedReason: status.deniedReason } : {}),
    ...(status.clockSkew === true ? { clockSkew: true } : {}),
    ...(status.pauseReason === 'member' || status.pauseReason === 'quota' ? { pauseReason: status.pauseReason } : {}),
    ...relayQuotaFields,
    ...(status.revokedNotice !== undefined && status.revokedNotice !== null ? { revokedNotice: status.revokedNotice } : {}),
    ...(status.networkId !== null ? { networkId: status.networkId } : {}),
    ...(gatewayOrigin !== undefined && status.networkId !== null ? { gatewayOrigin } : {}),
    maxPeers: status.maxPeers,
    directCapMs: status.directCapMs,
    directCapSource: status.directCapSource,
    ...(typeof status.forceRelay === 'boolean' ? { forceRelay: status.forceRelay } : {}),
    ...(typeof status.relayRoute === 'string' ? { relayRoute: status.relayRoute } : {}),
    ...(status.preferredRelayId !== undefined ? { preferredRelayId: status.preferredRelayId } : {}),
    ...(status.relayEdgeProbes !== undefined ? { relayEdgeProbes: status.relayEdgeProbes } : {}),
    ...(status.natType !== undefined ? { natType: status.natType } : {}),
    maxServers,
    mountedCount,
    limitReached: mountedCount >= maxServers,
    peers,
    ...(sync !== undefined ? { sync } : {}),
    ...(versionSync !== undefined ? { versionSync } : {}),
    ...(joinedOfficialViaInvite ? { joinedOfficialViaInvite: true } : {}),
  }
}

function isPeerMutationRoute(route: string): boolean {
  return (
    route === CLIENT_PEER_JOIN_ROUTE
    || route === CLIENT_PEER_LEAVE_ROUTE
    || route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE
    || route === CLIENT_PEER_TRUST_ROUTE
    || route === CLIENT_PEER_REPROBE_ROUTE
    || route === CLIENT_PEER_DISMISS_REVOKED_ROUTE
  )
}

function handlePeerUnavailable(
  res: ServerResponse,
  route: string,
  method: string,
  ctx: PeerRoutesContext,
): void {
  const identityError = ctx.getPeerIdentityError?.()
  if (identityError !== undefined && identityError !== '') {
    if (route === CLIENT_PEER_STATUS_ROUTE) {
      requireMethod(res, method, 'GET')
      const maxServers = effectiveMaxServers(ctx.pool, ctx.getMaxServers)
      responseJson(res, 200, {
        configured: false,
        nodeId: '',
        gatewayState: 'identity-error',
        identityError,
        maxPeers: null,
        maxServers,
        mountedCount: 0,
        limitReached: false,
        peers: [],
      })
      return
    }
    if (isPeerMutationRoute(route)) {
      responseJson(res, 503, { ok: false, error: { code: 'identity-error' } })
      return
    }
  }
  responseJson(res, 503, { ok: false, error: { code: 'peer-unavailable' } })
}

async function handlePeerPairingRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  engine: PeerEngine,
  ctx: PeerRoutesContext,
): Promise<void> {
  requireSameOriginPost(req, res, method)
  const body = await readJsonBody(req)
  const { pairing } = ctx
  if (body.action === 'start') {
    if (body.mode !== 'browser' && body.mode !== 'device') throw new PairingError('invalid-mode')
    if ('gateway' in body) throw new PairingError('invalid-gateway')
    if (OFFICIAL_PAIRING_ORIGIN === '') throw new PairingError('pairing-unavailable')
    responseJson(res, 200, {
      ok: true,
      ...await pairing.start({
        gateway: OFFICIAL_PAIRING_ORIGIN,
        deviceName: engine.pairingIdentity().deviceName,
        mode: body.mode,
      }),
    })
  } else if (body.action === 'status') {
    responseJson(res, 200, { ok: true, ...await pairing.ensureReady() })
  } else if (body.action === 'networks') {
    responseJson(res, 200, { ok: true, networks: await pairing.networks() })
  } else if (body.action === 'profile') {
    responseJson(res, 200, { ok: true, ...await pairing.profile() })
  } else if (body.action === 'relays' && typeof body.networkId === 'string') {
    responseJson(res, 200, { ok: true, relays: await pairing.relays(body.networkId) })
  } else if (body.action === 'create' && typeof body.name === 'string') {
    const mode = body.admissionMode
    if (mode !== undefined && mode !== 'key' && mode !== 'manual' && mode !== 'both') throw new PairingError('invalid-mode')
    responseJson(res, 200, { ok: true, network: await pairing.create(body.name, mode) })
  } else if (body.action === 'rename' && typeof body.networkId === 'string' && typeof body.name === 'string') {
    responseJson(res, 200, { ok: true, network: await pairing.rename(body.networkId, body.name) })
  } else if (body.action === 'join' && typeof body.networkId === 'string') {
    let preferredRelayId: string | null | undefined
    if ('preferredRelayId' in body && body.preferredRelayId !== undefined) {
      const rawPreferred = body.preferredRelayId
      if (rawPreferred !== null && (typeof rawPreferred !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(rawPreferred))) {
        throw new PairingError('invalid-relay')
      }
      preferredRelayId = rawPreferred
    }
    const { gateway, permit } = await pairing.permit(body.networkId, engine.pairingIdentity().publicKeyHex)
    const tls = gateway.protocol === 'https:'
    const invite = buildKeylessInviteUri({
      rawHost: gateway.hostname,
      hostname: gateway.hostname,
      port: gateway.port === '' ? (tls ? 443 : 80) : Number(gateway.port),
      tls,
      networkId: body.networkId,
    })
    const officialOrigin = ctx.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN
    const consoleOrigin = officialOrigin !== '' ? sanitizeConsoleOrigin(officialOrigin) : null
    const joinOptions = {
      ...(preferredRelayId !== undefined ? { preferredRelayId } : {}),
      ...(consoleOrigin !== null ? { gatewayConsoleOrigin: consoleOrigin } : {}),
    }
    const result = Object.keys(joinOptions).length > 0
      ? await engine.joinNetwork(invite, permit, joinOptions)
      : await engine.joinNetwork(invite, permit)
    if (result.ok) ctx.telemetry?.notifyStateChanged()
    responseJson(res, result.ok ? 200 : 400, result)
  } else if (body.action === 'cancel') {
    await pairing.cancel({ onlyIfPending: body.onlyIfPending === true })
    responseJson(res, 200, { ok: true })
  } else {
    throw new PairingError('invalid-action')
  }
}

async function handlePeerLeaveRoute(
  res: ServerResponse,
  engine: PeerEngine,
  body: Record<string, unknown>,
  telemetry: TelemetryClient | undefined,
): Promise<void> {
  const expectedNetworkId =
    typeof body.expectedNetworkId === 'string' && body.expectedNetworkId.trim() !== ''
      ? body.expectedNetworkId.trim()
      : undefined
  if (expectedNetworkId !== undefined) {
    const currentNetworkId = engine.status().networkId ?? null
    if (currentNetworkId !== expectedNetworkId) {
      responseJson(res, 409, {
        ok: false,
        error: { code: 'network-changed', currentNetworkId },
      })
      return
    }
  }
  const out = await engine.leaveNetwork()
  telemetry?.notifyStateChanged()
  const gatewaySynced =
    out !== null && typeof out === 'object' && typeof (out as { gatewaySynced?: unknown }).gatewaySynced === 'boolean'
      ? (out as { gatewaySynced: boolean }).gatewaySynced
      : undefined
  responseJson(res, 200, gatewaySynced !== undefined ? { ok: true, gatewaySynced } : { ok: true })
}

export async function handlePeerRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  method: string,
  ctx: PeerRoutesContext,
): Promise<boolean> {
  if (!route.startsWith(CLIENT_PEER_PREFIX)) return false
  const engine = ctx.getPeerEngine?.()
  if (engine === undefined) {
    handlePeerUnavailable(res, route, method, ctx)
    return true
  }
  if (route === CLIENT_PEER_STATUS_ROUTE) {
    requireMethod(res, method, 'GET')
    responseJson(res, 200, peerStatusBodyOf(engine, ctx))
    return true
  }
  if (route === CLIENT_PEER_PAIRING_ROUTE) {
    await handlePeerPairingRoute(req, res, method, engine, ctx)
    return true
  }
  if (!isPeerMutationRoute(route)) return false
  requireSameOriginPost(req, res, method)
  const body = await readJsonBody(req)
  if (route === CLIENT_PEER_JOIN_ROUTE) {
    await handlePeerJoinRoute(res, engine, body, {
      fetchImpl: ctx.fetchImpl,
      officialPairingOrigin: ctx.officialPairingOrigin,
      telemetry: ctx.telemetry,
      selectionCache: ctx.selectionCache,
    })
    return true
  }
  if (route === CLIENT_PEER_LEAVE_ROUTE) {
    await handlePeerLeaveRoute(res, engine, body, ctx.telemetry)
    return true
  }
  if (route === CLIENT_PEER_DISMISS_REVOKED_ROUTE) {
    engine.dismissRevokedNotice?.()
    responseJson(res, 200, { ok: true })
    return true
  }
  if (route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE) {
    const nodeId = body.nodeId
    const mounted = body.mounted
    if (typeof nodeId !== 'string' || nodeId === '' || typeof mounted !== 'boolean') {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'nodeId (non-empty string) and mounted (boolean) are required' } })
      return true
    }
    // 引擎内部按小写 8-hex 存节点 id——路由层先归一，大小写粘贴无感。
    engine.setNodeDisabled(nodeId.toLowerCase(), !mounted)
    responseJson(res, 200, { ok: true })
    return true
  }
  if (route === CLIENT_PEER_TRUST_ROUTE) {
    const nodeId = body.nodeId
    if (typeof nodeId !== 'string' || nodeId === '') {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'nodeId (non-empty string) is required' } })
      return true
    }
    if (!engine.trustPeer(nodeId.toLowerCase())) {
      responseJson(res, 404, { ok: false, error: { code: 'unknown-peer' } })
      return true
    }
    responseJson(res, 200, { ok: true })
    return true
  }
  if ('preferredRelayId' in body) {
    const rawPreferred = body.preferredRelayId
    if (rawPreferred !== null && (typeof rawPreferred !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(rawPreferred))) {
      responseJson(res, 400, { ok: false, error: { code: 'invalid-relay' } })
      return true
    }
    engine.setPreferredRelay?.(rawPreferred)
    responseJson(res, 200, { ok: true })
    return true
  }
  engine.reprobePunch()
  responseJson(res, 200, { ok: true })
  return true
}
