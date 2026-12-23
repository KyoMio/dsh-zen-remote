import type { WebSocket } from 'ws';

import {
  PEER_DIRECT_MAX_RTT_MS_MAX,
  PEER_DIRECT_MAX_RTT_MS_MIN,
} from '../store/types.js';
import type { GatewayStore, MemberRecord, NetworkRecord } from '../store/types.js';
import type { PeerTuningSettings } from '../store/advanced-tuning.js';
import type { MemberChangedEvent } from '../http/auth.js';
import { decryptSecret } from '../master-key.js';
import type { VerifyJoinPermit } from './owner-permits.js';
import {
  normalizeNetworkId,
  normalizeNodeId,
  normalizePublicKeyHex,
  verifyGatewayChallengeSignature,
  verifyJoinKeyProofHex,
} from './peer-crypto.js';
import type { RelayAdmission, RelayAuthority } from './relay-authority.js';
import type { RelayUsageMeter } from './relay-usage-meter.js';
import { maxSemver } from '../update/version.js';
import {
  connKey,
  deny,
  denyWithVersion,
  endpointString,
  parseLanEndpoints,
  parseName,
  parseVersionField,
  peerView,
  sendJson,
} from './hub-connections.js';
import type { ConnState, ReconnectingEntry } from './hub-connections.js';

export interface HubAuthAdmissionDeps {
  store: Pick<
    GatewayStore,
    'getNetwork' | 'findUserById' | 'resolveEffectiveUserQuota' | 'upsertMemberJoinAttempt' | 'listMembers'
  >;
  masterKey: Buffer;
  verifyJoinPermit: VerifyJoinPermit | undefined;
  relayAuthority: RelayAuthority | undefined;
  relayMeter: RelayUsageMeter | undefined;
  timestampWindowMs: number;
  reconnectGraceMs: number;
  wireCompatLevel: number;
  minClientWireCompatLevel: number;
  maxClientWireCompatLevel: number;
  now: () => number;
  isClosed: () => boolean;
  getGatewayVersion: () => string | null;
  getLatestKnownPluginVersion: (() => string | null) | null;
  getStunPorts: () => { primaryPort: number; altPort: number | null } | null;
  getForceRelay: () => boolean;
  getPeerTuning: () => PeerTuningSettings;
  ensureStartupSettingsLoaded: () => Promise<void>;
  ensureHostedPwaWelcomeLoaded: () => Promise<Record<string, unknown> | null>;
  getCachedHostedPwaWelcome: () => Record<string, unknown> | null;
  allocateConnSeq: () => number;
  getNetworkConns: (networkId: string) => ReadonlyMap<string, ConnState> | undefined;
  getAllNetworks: () => ReadonlyMap<string, ReadonlyMap<string, ConnState>>;
  getAuthorizedConn: (networkId: string, nodeId: string) => ConnState | undefined;
  setAuthorizedConn: (conn: ConnState) => void;
  getReconnectingEntries: () => ReadonlyMap<string, ReconnectingEntry>;
  getHangingConns: () => Map<string, ConnState>;
  getPausedConns: () => Map<string, ConnState>;
  assignContinuity: (conn: ConnState) => void;
  finishReconnectGrace: (key: string, notify: boolean, type?: 'peer-left' | 'peer-paused') => void;
  replaceExisting: (networkId: string, nodeId: string) => void;
  killConn: (conn: ConnState, reason: string) => void;
  startConnHeartbeat: (conn: ConnState) => void;
  broadcast: (networkId: string, message: Record<string, unknown>, excludeNodeId?: string, audience?: 'legacy' | 'continuity') => void;
  recordNetworkOwner: (networkId: string, ownerId: string) => void;
  prewarmOwnerQuota: (networkId: string) => void;
  onUserDisabledQuotaCleanup: (userId: string) => void;
  onRelayCatalog: (conn: ConnState, admission: RelayAdmission) => void;
  onPublishTopology: (networkId: string) => void;
}

interface ParsedAuthRequest {
  networkId: string;
  nodeId: string;
  publicKeyHex: string;
  timestamp: number;
  signatureHex: string;
  runtimeId: string | undefined;
  pluginVersion: string | null;
  recommendedGatewayVersion: string | null;
}

export class HubAuthAdmission {
  private readonly deps: HubAuthAdmissionDeps;
  private admissionEpoch = 0;
  private readonly ownerDisabledEpoch = new Map<string, number>();
  private readonly memberEpochs = new Map<string, number>();
  private readonly networkMaxPeers = new Map<string, { maxPeers: number; peerDirectMaxRttMs: number; seq: number }>();
  private observedRecommendedGatewayVersion: string | null = null;

  constructor(deps: HubAuthAdmissionDeps) {
    this.deps = deps;
  }

  getObservedRecommendedGatewayVersion(): string | null {
    return this.observedRecommendedGatewayVersion;
  }

  getOwnerDisabledEpoch(ownerId: string): number {
    return this.ownerDisabledEpoch.get(ownerId) ?? 0;
  }

  getCachedNetworkLimits(networkId: string): { maxPeers: number; peerDirectMaxRttMs: number; seq: number } | undefined {
    return this.networkMaxPeers.get(networkId);
  }

  deleteCachedNetworkLimits(networkId: string): void {
    this.networkMaxPeers.delete(networkId);
  }

  bumpMemberEpoch(networkId: string, nodeId: string): number {
    const key = connKey(networkId, nodeId);
    const next = (this.memberEpochs.get(key) ?? 0) + 1;
    this.memberEpochs.set(key, next);
    return next;
  }

  getRecommendedPluginVersion(networkId?: string, extraPluginVersion?: string | null): string | null {
    const candidates: Array<string | null> = [
      this.deps.getLatestKnownPluginVersion?.() ?? null,
      extraPluginVersion ?? null,
    ];
    if (networkId !== undefined) {
      for (const peer of this.deps.getNetworkConns(networkId)?.values() ?? []) {
        candidates.push(peer.pluginVersion);
      }
    } else {
      for (const net of this.deps.getAllNetworks().values()) {
        for (const peer of net.values()) {
          candidates.push(peer.pluginVersion);
        }
      }
    }
    return maxSemver(...candidates);
  }

  welcomeVersionFields(networkId: string, selfPluginVersion?: string | null): Record<string, unknown> {
    const gatewayVersion = this.deps.getGatewayVersion();
    const recommendedPluginVersion = this.getRecommendedPluginVersion(networkId, selfPluginVersion);
    return {
      ...(gatewayVersion !== null ? { gatewayVersion } : {}),
      recommendedPluginVersion,
      wireCompatLevel: this.deps.wireCompatLevel,
    };
  }

  welcomeAuthorized(conn: ConnState): void {
    const forceRelay = this.deps.getForceRelay();
    const peers = [...(this.deps.getNetworkConns(conn.networkId)?.values() ?? [])]
      .filter((c) => c !== conn)
      .map((c) => peerView(c, forceRelay));
    if (conn.continuityId !== undefined) {
      for (const { conn: peer, deadline } of this.deps.getReconnectingEntries().values()) {
        if (peer.networkId === conn.networkId && peer !== conn && this.deps.now() < deadline) {
          peers.push(peerView(peer, true));
        }
      }
    }
    const stunPorts = forceRelay ? null : this.deps.getStunPorts();
    const hostedPwa = this.deps.getCachedHostedPwaWelcome();
    sendJson(conn.ws, {
      type: 'welcome',
      status: 'authorized',
      connSeq: conn.connSeq,
      ...(conn.continuityId !== undefined ? { continuityId: conn.continuityId } : {}),
      maxPeers: conn.maxPeers,
      peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
      forceRelay,
      peerTuning: this.deps.getPeerTuning(),
      peers,
      ...this.welcomeVersionFields(conn.networkId, conn.pluginVersion),
      ...(stunPorts !== null ? { stun: stunPorts } : {}),
      ...(hostedPwa !== null ? { hostedPwa } : {}),
    });
  }

  registerAndAnnounce(conn: ConnState): void {
    try {
      this.deps.relayMeter?.prepareNetwork(
        conn.networkId,
        !this.deps.relayAuthority?.metersNetwork(conn.networkId),
      );
    } catch {
      /* The data path fails closed. */
    }
    conn.state = 'authorized';
    this.deps.recordNetworkOwner(conn.networkId, conn.ownerId);
    this.deps.setAuthorizedConn(conn);
    if (conn.relayCapable && this.deps.relayAuthority !== undefined) {
      const admission = this.deps.relayAuthority.register({
        networkId: conn.networkId,
        nodeId: conn.nodeId,
        publicKeyHex: conn.publicKeyHex,
      });
      if (admission !== null) {
        conn.relayAdmission = admission;
        this.deps.onRelayCatalog(conn, admission);
      }
    }
    const forceRelay = this.deps.getForceRelay();
    const net = this.deps.getNetworkConns(conn.networkId);
    const others = [...(net?.values() ?? [])].filter((c) => c !== conn);
    this.deps.broadcast(conn.networkId, {
      type: 'peer-joined',
      nodeId: conn.nodeId,
      publicKeyHex: conn.publicKeyHex,
      name: conn.name,
      lanEndpoints: forceRelay ? [] : conn.lanEndpoints,
      natType: conn.natType,
      ...(conn.natType === 'symmetric' ? { portDelta: forceRelay ? null : conn.portDelta } : {}),
      reflexiveEndpoint: forceRelay ? null : endpointString(conn.reflexive),
      connSeq: conn.connSeq,
      ...(conn.continuityId !== undefined ? { continuityId: conn.continuityId } : {}),
      pluginVersion: conn.pluginVersion,
    }, conn.nodeId);
    if (!forceRelay) {
      for (const other of others) {
        sendJson(conn.ws, {
          type: 'punch-coordinate',
          peerNodeId: other.nodeId,
          publicKeyHex: other.publicKeyHex,
          lanEndpoints: other.lanEndpoints,
          reflexiveEndpoint: endpointString(other.reflexive),
          natType: other.natType,
          ...(other.natType === 'symmetric' ? { portDelta: other.portDelta } : {}),
          connSeq: other.connSeq,
          startAfterMs: 20,
        });
        sendJson(other.ws, {
          type: 'punch-coordinate',
          peerNodeId: conn.nodeId,
          publicKeyHex: conn.publicKeyHex,
          lanEndpoints: conn.lanEndpoints,
          reflexiveEndpoint: endpointString(conn.reflexive),
          natType: conn.natType,
          ...(conn.natType === 'symmetric' ? { portDelta: conn.portDelta } : {}),
          connSeq: conn.connSeq,
          startAfterMs: 20,
        });
      }
    }
    this.deps.prewarmOwnerQuota(conn.networkId);
    this.deps.onPublishTopology(conn.networkId);
  }

  private validateAuthPayload(
    ws: WebSocket,
    message: Record<string, unknown>,
    challengeHex: string,
  ): ParsedAuthRequest | null {
    const networkId = normalizeNetworkId(message['networkId']);
    const nodeId = normalizeNodeId(message['nodeId']);
    const publicKeyHex = normalizePublicKeyHex(message['publicKeyHex']);
    const timestamp = message['timestamp'];
    const signatureHex = message['signatureHex'];
    const runtimeId = message['runtimeId'];
    if (
      networkId === null || nodeId === null || publicKeyHex === null ||
      typeof timestamp !== 'number' || !Number.isInteger(timestamp) ||
      typeof signatureHex !== 'string' ||
      (runtimeId !== undefined && (this.deps.reconnectGraceMs === 0 || typeof runtimeId !== 'string' || !/^[0-9a-f]{32}$/.test(runtimeId)))
    ) {
      deny(ws, 'malformed auth message');
      return null;
    }
    if (Math.abs(this.deps.now() - timestamp) > this.deps.timestampWindowMs) {
      deny(ws, 'timestamp out of range');
      return null;
    }
    if (!verifyGatewayChallengeSignature({
      networkId, nodeId, publicKeyHex, challengeHex, timestamp, signatureHex, ...(runtimeId !== undefined ? { runtimeId } : {}),
    })) {
      deny(ws, 'challenge signature verification failed');
      return null;
    }
    if (!this.checkWireCompat(ws, message)) return null;
    return {
      networkId,
      nodeId,
      publicKeyHex,
      timestamp,
      signatureHex,
      runtimeId: typeof runtimeId === 'string' ? runtimeId : undefined,
      pluginVersion: parseVersionField(message['pluginVersion']),
      recommendedGatewayVersion: parseVersionField(message['recommendedGatewayVersion']),
    };
  }

  private checkWireCompat(ws: WebSocket, message: Record<string, unknown>): boolean {
    const clientWireCompat =
      typeof message['wireCompatLevel'] === 'number' && Number.isInteger(message['wireCompatLevel'])
        ? (message['wireCompatLevel'] as number)
        : null;
    const clientMinReq =
      typeof message['minRequiredWireCompatLevel'] === 'number' && Number.isInteger(message['minRequiredWireCompatLevel'])
        ? (message['minRequiredWireCompatLevel'] as number)
        : null;
    if (clientMinReq !== null && this.deps.wireCompatLevel < clientMinReq) {
      denyWithVersion(ws, 'version-incompatible:gateway-too-old', this.deps.getGatewayVersion());
      return false;
    }
    if (clientWireCompat !== null) {
      if (clientWireCompat < this.deps.minClientWireCompatLevel) {
        denyWithVersion(ws, 'version-incompatible:plugin-too-old', this.deps.getGatewayVersion());
        return false;
      }
      if (clientWireCompat > this.deps.maxClientWireCompatLevel) {
        denyWithVersion(ws, 'version-incompatible:gateway-too-old', this.deps.getGatewayVersion());
        return false;
      }
    }
    return true;
  }

  private async upsertMemberForAuth(
    ws: WebSocket,
    req: ParsedAuthRequest,
    network: NetworkRecord,
    message: Record<string, unknown>,
    challengeHex: string,
    epoch: number,
    memberEpoch: number,
    maxPeersCap: number | undefined,
    isAborted: () => boolean,
  ): Promise<MemberRecord | null> {
    const proof = message['joinKeyProofHex'];
    let joinKeyMatched = false;
    if (typeof proof === 'string' && network.joinKeyEnc !== '') {
      try {
        const joinKey = decryptSecret(network.joinKeyEnc, this.deps.masterKey);
        joinKeyMatched = verifyJoinKeyProofHex({ joinKey, networkId: req.networkId, nodeId: req.nodeId, challengeHex, proofHex: proof });
      } catch {
        joinKeyMatched = false;
      }
    }
    const name = parseName(message['name']);
    const isReconnect = message['reconnect'] === true;
    try {
      let pairingOwnerId: string | undefined;
      if (message['joinPermit'] !== undefined) {
        if (typeof message['joinPermit'] !== 'string' || proof !== undefined || isReconnect || this.deps.verifyJoinPermit === undefined) {
          deny(ws, 'pairing permit rejected');
          return null;
        }
        const ownerId = await this.deps.verifyJoinPermit(message['joinPermit'], { networkId: req.networkId, publicKeyHex: req.publicKeyHex });
        if (isAborted()) return null;
        if (
          ownerId !== network.ownerId ||
          !this.admissionCurrent(ws, network.ownerId, epoch) ||
          (this.memberEpochs.get(connKey(req.networkId, req.nodeId)) ?? 0) !== memberEpoch
        ) {
          deny(ws, 'pairing permit rejected');
          return null;
        }
        pairingOwnerId = ownerId;
      }
      const member = await this.deps.store.upsertMemberJoinAttempt({
        networkId: req.networkId,
        nodeId: req.nodeId,
        name,
        publicKeyHex: req.publicKeyHex,
        joinKeyMatched,
        verifiedJoinKeyEnc: joinKeyMatched ? network.joinKeyEnc : undefined,
        pairingOwnerId,
        isReconnect,
        maxPeersCap,
      });
      if (isAborted()) return null;
      if (member === null) {
        deny(ws, message['joinPermit'] === undefined ? 'join key rejected' : 'pairing permit rejected');
        return null;
      }
      return member;
    } catch (error) {
      if (isAborted()) return null;
      const code = (error as { code?: string }).code;
      if (code === 'invite-expired') { deny(ws, 'invite link expired or exhausted'); return null; }
      if (code === 'member-removed') { deny(ws, 'removed from network'); return null; }
      deny(ws, code === 'limit-reached' ? 'network is full' : 'join attempt rejected by gateway');
      return null;
    }
  }

  private finalizeAuthConnection(conn: ConnState, status: MemberRecord['status'], pauseHold: boolean): ConnState | null {
    const hangKey = connKey(conn.networkId, conn.nodeId);
    const hanging = this.deps.getHangingConns();
    const pausedConns = this.deps.getPausedConns();
    if (status === 'authorized') {
      this.deps.assignContinuity(conn);
      this.deps.replaceExisting(conn.networkId, conn.nodeId);
      this.welcomeAuthorized(conn);
      this.registerAndAnnounce(conn);
      this.deps.startConnHeartbeat(conn);
      return conn;
    }
    if (status === 'pending' || status === 'mismatch') {
      this.deps.finishReconnectGrace(hangKey, true);
      const oldHang = hanging.get(hangKey);
      if (oldHang !== undefined) this.deps.killConn(oldHang, 'replaced by a new connection');
      sendJson(conn.ws, {
        type: 'welcome',
        status,
        ...(status === 'pending' ? { maxPeers: conn.maxPeers } : {}),
        peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
        ...this.welcomeVersionFields(conn.networkId, conn.pluginVersion),
      });
      hanging.set(hangKey, conn);
      this.deps.startConnHeartbeat(conn);
      this.deps.onPublishTopology(conn.networkId);
      return conn;
    }
    if (status === 'paused') {
      this.deps.finishReconnectGrace(hangKey, true);
      if (!pauseHold) {
        deny(conn.ws, `membership ${status}`);
        return null;
      }
      const oldPaused = pausedConns.get(hangKey);
      if (oldPaused !== undefined) this.deps.killConn(oldPaused, 'replaced by a new connection');
      const oldHang = hanging.get(hangKey);
      if (oldHang !== undefined) this.deps.killConn(oldHang, 'replaced by a new connection');
      conn.state = 'paused';
      sendJson(conn.ws, {
        type: 'welcome',
        status: 'paused',
        maxPeers: conn.maxPeers,
        peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
        ...this.welcomeVersionFields(conn.networkId, conn.pluginVersion),
      });
      pausedConns.set(hangKey, conn);
      this.deps.startConnHeartbeat(conn);
      return conn;
    }
    deny(conn.ws, `membership ${status}`);
    return null;
  }

  async handleAuth(
    ws: WebSocket,
    message: Record<string, unknown>,
    challengeHex: string,
    remoteIp: string | null,
    isAborted: () => boolean,
  ): Promise<ConnState | null> {
    const epoch = this.admissionEpoch;
    const req = this.validateAuthPayload(ws, message, challengeHex);
    if (req === null) return null;
    const preReadSeq = this.networkMaxPeers.get(req.networkId)?.seq ?? 0;
    let network: NetworkRecord | null;
    try {
      network = await this.deps.store.getNetwork(req.networkId);
    } catch {
      if (!isAborted()) deny(ws, 'gateway storage unavailable');
      return null;
    }
    if (isAborted()) return null;
    if (network === null) {
      deny(ws, 'network not found');
      return null;
    }
    this.deps.recordNetworkOwner(req.networkId, network.ownerId);
    let maxPeersCap: number | undefined;
    try {
      const owner = await this.deps.store.findUserById(network.ownerId);
      if (isAborted()) return null;
      if (owner !== null && owner.role !== 'admin') {
        const quota = await this.deps.store.resolveEffectiveUserQuota(network.ownerId, this.deps.now());
        if (isAborted()) return null;
        maxPeersCap = quota.group.maxPeersPerNetwork;
      }
    } catch {
      if (!isAborted()) deny(ws, 'gateway storage unavailable');
      return null;
    }
    if (isAborted() || !await this.checkOwnerAdmission(ws, network.ownerId, epoch) || isAborted() || !this.admissionCurrent(ws, network.ownerId, epoch)) return null;
    const memberEpoch = this.memberEpochs.get(connKey(req.networkId, req.nodeId)) ?? 0;
    const member = await this.upsertMemberForAuth(ws, req, network, message, challengeHex, epoch, memberEpoch, maxPeersCap, isAborted);
    if (member === null) return null;

    await this.deps.ensureStartupSettingsLoaded();
    if (isAborted()) return null;
    if (!await this.checkOwnerAdmission(ws, network.ownerId, epoch) || isAborted() || !this.admissionCurrent(ws, network.ownerId, epoch)) return null;
    if ((this.memberEpochs.get(connKey(req.networkId, req.nodeId)) ?? 0) !== memberEpoch) {
      ws.close(1013, 'membership changed during authentication');
      return null;
    }
    if (isAborted()) return null;
    const limits = this.resolveNetworkLimits(req.networkId, preReadSeq, network, {
      maxPeers: network.maxPeers,
      peerDirectMaxRttMs: network.peerDirectMaxRttMs,
    });
    const conn: ConnState = {
      relayCapable: message['relayEdgeVersion'] === 1,
      ...(req.runtimeId !== undefined ? { runtimeId: req.runtimeId } : {}),
      ws,
      stunAdmission: Symbol(),
      connSeq: this.deps.allocateConnSeq(),
      lastAliveAt: this.deps.now(),
      pingTimer: null,
      pongTimer: null,
      state: 'hanging',
      networkId: req.networkId,
      nodeId: req.nodeId,
      ownerId: network.ownerId,
      deviceRole: member.deviceRole,
      maxPeers: limits.maxPeers,
      peerDirectMaxRttMs: limits.peerDirectMaxRttMs,
      publicKeyHex: req.publicKeyHex,
      name: member.name ?? parseName(message['name']),
      lanEndpoints: parseLanEndpoints(message['lanEndpoints']),
      natType: member.natType,
      portDelta: null,
      reflexive: null,
      remoteIp,
      connectedAt: this.deps.now(),
      pluginVersion: req.pluginVersion,
      recommendedGatewayVersion: req.recommendedGatewayVersion,
      pathReports: new Map(),
    };
    if ((member.status === 'authorized' || member.status === 'paused') && req.recommendedGatewayVersion !== null) {
      this.observedRecommendedGatewayVersion = maxSemver(
        this.observedRecommendedGatewayVersion,
        req.recommendedGatewayVersion,
      );
    }
    await this.deps.ensureHostedPwaWelcomeLoaded();
    return this.finalizeAuthConnection(conn, member.status, message['pauseHold'] === true);
  }

  admissionCurrent(ws: WebSocket, ownerId: string, epoch: number): boolean {
    if (this.deps.isClosed() || ws.readyState !== ws.OPEN) return false;
    if ((this.ownerDisabledEpoch.get(ownerId) ?? 0) <= epoch) return true;
    deny(ws, 'admission changed');
    return false;
  }

  async checkOwnerAdmission(ws: WebSocket, ownerId: string, epoch: number): Promise<boolean> {
    try {
      const owner = await this.deps.store.findUserById(ownerId);
      if (this.deps.isClosed() || ws.readyState !== ws.OPEN) return false;
      if (owner?.active && (this.ownerDisabledEpoch.get(ownerId) ?? 0) <= epoch) return true;
      deny(ws, 'account disabled or admission changed');
    } catch {
      deny(ws, 'gateway storage unavailable');
    }
    return false;
  }

  async promoteHangingConn(event: MemberChangedEvent): Promise<void> {
    const key = connKey(event.networkId, event.nodeId);
    const hanging = this.deps.getHangingConns();
    const conn = hanging.get(key);
    if (conn === undefined) return;
    const epoch = this.admissionEpoch;
    const memberEpoch = this.memberEpochs.get(key) ?? 0;
    const preReadSeq = this.networkMaxPeers.get(event.networkId)?.seq ?? 0;
    try {
      const members = await this.deps.store.listMembers(event.networkId);
      const member = members.find((m) => m.nodeId === event.nodeId);
      if (member?.status !== 'authorized') return;
      conn.publicKeyHex = member.publicKeyHex;
      conn.deviceRole = member.deviceRole;
    } catch {
      this.deps.killConn(conn, 'gateway storage unavailable');
      return;
    }
    let freshCapacity: NetworkRecord | null = null;
    try {
      freshCapacity = await this.deps.store.getNetwork(event.networkId);
    } catch {
      freshCapacity = null;
    }
    if (
      !await this.checkOwnerAdmission(conn.ws, conn.ownerId, epoch) ||
      !this.admissionCurrent(conn.ws, conn.ownerId, epoch) ||
      conn.state !== 'hanging' || hanging.get(key) !== conn ||
      (this.memberEpochs.get(key) ?? 0) !== memberEpoch
    ) return;
    hanging.delete(key);
    const prevAuth = this.deps.getAuthorizedConn(event.networkId, event.nodeId);
    if (prevAuth !== undefined) this.deps.killConn(prevAuth, 'replaced by a new connection');
    const limits = this.resolveNetworkLimits(event.networkId, preReadSeq, freshCapacity, {
      maxPeers: conn.maxPeers,
      peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
    });
    conn.maxPeers = limits.maxPeers;
    conn.peerDirectMaxRttMs = limits.peerDirectMaxRttMs;
    if (conn.recommendedGatewayVersion !== null) {
      this.observedRecommendedGatewayVersion = maxSemver(
        this.observedRecommendedGatewayVersion,
        conn.recommendedGatewayVersion,
      );
    }
    this.deps.assignContinuity(conn);
    this.welcomeAuthorized(conn);
    this.registerAndAnnounce(conn);
  }

  async promoteHeldPausedConn(event: { networkId: string; nodeId: string }): Promise<boolean> {
    const key = connKey(event.networkId, event.nodeId);
    const pausedConns = this.deps.getPausedConns();
    const conn = pausedConns.get(key);
    if (conn === undefined) return false;
    const epoch = this.admissionEpoch;
    const memberEpoch = this.memberEpochs.get(key) ?? 0;
    const preReadSeq = this.networkMaxPeers.get(event.networkId)?.seq ?? 0;
    let member: MemberRecord | null = null;
    try {
      member = (await this.deps.store.listMembers(event.networkId)).find((m) => m.nodeId === event.nodeId) ?? null;
    } catch {
      this.deps.killConn(conn, 'gateway storage unavailable');
      return true;
    }
    if (member === null || member.status === 'revoked' || member.status === 'mismatch' || member.status === 'pending') {
      this.deps.killConn(conn, 'membership revoked or removed');
      return true;
    }
    if (member.status === 'paused') return true;
    let freshCapacity: NetworkRecord | null = null;
    try {
      freshCapacity = await this.deps.store.getNetwork(event.networkId);
    } catch {
      freshCapacity = null;
    }
    if (
      !await this.checkOwnerAdmission(conn.ws, conn.ownerId, epoch) ||
      !this.admissionCurrent(conn.ws, conn.ownerId, epoch) ||
      conn.state !== 'paused' || pausedConns.get(key) !== conn ||
      (this.memberEpochs.get(key) ?? 0) !== memberEpoch
    ) return true;
    pausedConns.delete(key);
    conn.publicKeyHex = member.publicKeyHex;
    conn.deviceRole = member.deviceRole;
    const limits = this.resolveNetworkLimits(event.networkId, preReadSeq, freshCapacity, {
      maxPeers: conn.maxPeers,
      peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
    });
    conn.maxPeers = limits.maxPeers;
    conn.peerDirectMaxRttMs = limits.peerDirectMaxRttMs;
    conn.stunAdmission = Symbol();
    conn.connSeq = this.deps.allocateConnSeq();
    this.deps.assignContinuity(conn);
    this.welcomeAuthorized(conn);
    this.registerAndAnnounce(conn);
    return true;
  }

  resolveNetworkLimits(
    networkId: string,
    preReadSeq: number,
    db: NetworkRecord | null,
    fallback: { maxPeers: number; peerDirectMaxRttMs: number },
  ): { maxPeers: number; peerDirectMaxRttMs: number } {
    const currentCached = this.networkMaxPeers.get(networkId);
    if (currentCached !== undefined && currentCached.seq !== preReadSeq) {
      return { maxPeers: currentCached.maxPeers, peerDirectMaxRttMs: currentCached.peerDirectMaxRttMs };
    }
    if (currentCached === undefined && db !== null) {
      this.networkMaxPeers.set(networkId, { maxPeers: db.maxPeers, peerDirectMaxRttMs: db.peerDirectMaxRttMs, seq: 0 });
    }
    return db !== null
      ? { maxPeers: db.maxPeers, peerDirectMaxRttMs: db.peerDirectMaxRttMs }
      : (currentCached ?? fallback);
  }

  onNetworkUpdated(networkId: string, maxPeers: number, peerDirectMaxRttMs: number): void {
    if (
      this.deps.isClosed()
      || typeof maxPeers !== 'number' || !Number.isInteger(maxPeers) || maxPeers < 2
      || typeof peerDirectMaxRttMs !== 'number' || !Number.isInteger(peerDirectMaxRttMs)
      || peerDirectMaxRttMs < PEER_DIRECT_MAX_RTT_MS_MIN || peerDirectMaxRttMs > PEER_DIRECT_MAX_RTT_MS_MAX
    ) return;
    const prev = this.networkMaxPeers.get(networkId);
    if (prev?.maxPeers === maxPeers && prev?.peerDirectMaxRttMs === peerDirectMaxRttMs) return;
    this.networkMaxPeers.set(networkId, { maxPeers, peerDirectMaxRttMs, seq: (prev?.seq ?? 0) + 1 });
    for (const conn of this.deps.getNetworkConns(networkId)?.values() ?? []) {
      conn.maxPeers = maxPeers;
      conn.peerDirectMaxRttMs = peerDirectMaxRttMs;
    }
    for (const conn of this.deps.getHangingConns().values()) {
      if (conn.networkId === networkId) {
        conn.maxPeers = maxPeers;
        conn.peerDirectMaxRttMs = peerDirectMaxRttMs;
      }
    }
    for (const conn of this.deps.getPausedConns().values()) {
      if (conn.networkId === networkId) {
        conn.maxPeers = maxPeers;
        conn.peerDirectMaxRttMs = peerDirectMaxRttMs;
      }
    }
    this.deps.broadcast(networkId, { type: 'network-updated', networkId, maxPeers, peerDirectMaxRttMs });
  }

  onUserDisabled(userId: string): void {
    this.ownerDisabledEpoch.set(userId, ++this.admissionEpoch);
    for (const [key, entry] of this.deps.getReconnectingEntries()) {
      if (entry.conn.ownerId === userId) this.deps.finishReconnectGrace(key, true);
    }
    const affected = new Set<string>();
    for (const [networkId, net] of this.deps.getAllNetworks()) {
      for (const conn of [...net.values()]) {
        if (conn.ownerId !== userId) continue;
        this.deps.killConn(conn, 'account disabled');
        affected.add(networkId);
      }
    }
    for (const conn of [...this.deps.getHangingConns().values()]) {
      if (conn.ownerId !== userId) continue;
      this.deps.killConn(conn, 'account disabled');
      affected.add(conn.networkId);
    }
    for (const conn of [...this.deps.getPausedConns().values()]) {
      if (conn.ownerId !== userId) continue;
      this.deps.killConn(conn, 'account disabled');
      affected.add(conn.networkId);
    }
    this.deps.onUserDisabledQuotaCleanup(userId);
    for (const networkId of affected) this.deps.onPublishTopology(networkId);
  }
}
