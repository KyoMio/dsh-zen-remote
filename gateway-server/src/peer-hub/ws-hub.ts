import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

import {
  DEFAULT_PEER_TUNING,
  parseStoredAdvancedTuning,
} from '../store/advanced-tuning.js';
import type { AdvancedTuningSettings, PeerTuningSettings } from '../store/advanced-tuning.js';
import type {
  GatewayStore,
  MemberRecord,
} from '../store/types.js';
import type {
  GatewayHooks,
  MemberChangedEvent,
  NetworkTopologySnapshot,
  RuntimeStatsSnapshot,
  TopologyPwaTunnelSummary,
  ParsedCidr,
} from '../http/auth.js';
import { parseTrustedProxyCidrs } from '../http/auth.js';
import type { MemberPwaTopologyFields } from '../pwa-tunnel/routes.js';
import type { VerifyJoinPermit } from './owner-permits.js';
import { PeerRateLimiter } from './rate-limiter.js';
import type { RelayAdmission, RelayAuthority, RelayResidence } from './relay-authority.js';
import type { RelayUsageMeter } from './relay-usage-meter.js';
import type { NatObservation } from './udp-stun.js';
import {
  GATEWAY_WIRE_COMPAT_LEVEL,
  parseSemver,
  readPackageVersion,
  resolveAppRootPackagePath,
} from '../update/version.js';
import {
  HubConnectionManager,
  resolvePreAuthClientIp,
} from './hub-connections.js';
import { HubAuthAdmission } from './hub-auth.js';
import { HubRelayQuotaManager } from './hub-relay-quota.js';
import { HubNatTopologyManager } from './hub-nat-topology.js';
import { HubHostedTelemetryManager } from './hub-hosted-telemetry.js';

const WS_PATH = '/peer/v1/ws';
const TIMESTAMP_WINDOW_MS = 5 * 60_000;
const DEFAULT_WS_PING_INTERVAL_MS = 10_000;
const DEFAULT_WS_PONG_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_TARGET_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_PRE_AUTH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_PRE_AUTH_SOCKETS = 256;
const DEFAULT_MAX_PRE_AUTH_PER_IP = 16;

export interface PeerWsHubOptions {
  store: GatewayStore;
  reconnectGraceMs?: number;
  verifyJoinPermit?: VerifyJoinPermit;
  relayAuthority?: RelayAuthority;
  relayMeter?: RelayUsageMeter;
  masterKey: Buffer;
  rateTickMs?: number | null;
  flushMs?: number | null;
  timestampWindowMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  maxTargetBufferedBytes?: number;
  preAuthTimeoutMs?: number;
  maxPreAuthSockets?: number;
  maxPreAuthPerIp?: number;
  trustedProxies?: readonly string[];
  now?: () => number;
  stunPorts?: () => { primaryPort: number; altPort: number | null } | null;
  gatewayVersion?: string | (() => string | null);
  getLatestKnownPluginVersion?: () => string | null;
  wireCompatRange?: { level?: number; minClientLevel?: number; maxClientLevel?: number };
  hostedPwa?: {
    getWelcomeSummary: () => Promise<Record<string, unknown>> | Record<string, unknown>;
    onHostedFrame: (networkId: string, nodeId: string, buf: Buffer) => void;
    onPeerDisconnected: (networkId: string, nodeId: string) => void;
    getTopologyExtension?: (networkId: string, members: MemberRecord[]) => Promise<{
      pwaTunnel: TopologyPwaTunnelSummary;
      byNodeId: Map<string, MemberPwaTopologyFields>;
    }>;
  };
  onUnhandledUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

interface ValidatedHubOptions {
  pingIntervalMs: number;
  pongTimeoutMs: number;
  reconnectGraceMs: number;
  maxTargetBufferedBytes: number;
  preAuthTimeoutMs: number;
  maxPreAuthSockets: number;
  maxPreAuthPerIp: number;
}

function validateHubOptions(options: PeerWsHubOptions): ValidatedHubOptions {
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS;
  if (!Number.isInteger(pingIntervalMs) || pingIntervalMs < 0 || pingIntervalMs > 2_147_483_647) {
    throw new TypeError('PeerWsHub: invalid pingIntervalMs');
  }
  const pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS;
  if (!Number.isInteger(pongTimeoutMs) || pongTimeoutMs < 1 || pongTimeoutMs > 2_147_483_647) {
    throw new TypeError('PeerWsHub: invalid pongTimeoutMs');
  }
  const reconnectGraceMs = options.reconnectGraceMs ?? 15_000;
  if (!Number.isInteger(reconnectGraceMs) || reconnectGraceMs < 0 || reconnectGraceMs > 2_147_483_647) {
    throw new TypeError('PeerWsHub: invalid reconnectGraceMs');
  }
  const maxTargetBufferedBytes = options.maxTargetBufferedBytes ?? DEFAULT_MAX_TARGET_BUFFERED_BYTES;
  if (!Number.isInteger(maxTargetBufferedBytes) || maxTargetBufferedBytes < 0) {
    throw new TypeError('PeerWsHub: invalid maxTargetBufferedBytes');
  }
  const preAuthTimeoutMs = options.preAuthTimeoutMs ?? DEFAULT_PRE_AUTH_TIMEOUT_MS;
  if (!Number.isInteger(preAuthTimeoutMs) || preAuthTimeoutMs < 1 || preAuthTimeoutMs > 2_147_483_647) {
    throw new TypeError('PeerWsHub: invalid preAuthTimeoutMs');
  }
  const maxPreAuthSockets = options.maxPreAuthSockets ?? DEFAULT_MAX_PRE_AUTH_SOCKETS;
  if (!Number.isInteger(maxPreAuthSockets) || maxPreAuthSockets < 1) {
    throw new TypeError('PeerWsHub: invalid maxPreAuthSockets');
  }
  const maxPreAuthPerIp = options.maxPreAuthPerIp ?? DEFAULT_MAX_PRE_AUTH_PER_IP;
  if (!Number.isInteger(maxPreAuthPerIp) || maxPreAuthPerIp < 1) {
    throw new TypeError('PeerWsHub: invalid maxPreAuthPerIp');
  }
  return {
    pingIntervalMs,
    pongTimeoutMs,
    reconnectGraceMs,
    maxTargetBufferedBytes,
    preAuthTimeoutMs,
    maxPreAuthSockets,
    maxPreAuthPerIp,
  };
}

function createGatewayVersionProvider(
  gatewayVersion: PeerWsHubOptions['gatewayVersion'],
): () => string | null {
  if (typeof gatewayVersion === 'function') {
    return () => parseSemver(gatewayVersion())?.normalized ?? null;
  }
  if (typeof gatewayVersion === 'string') {
    const fixed = parseSemver(gatewayVersion)?.normalized ?? null;
    return () => fixed;
  }
  const pkgPath = resolveAppRootPackagePath(import.meta.url);
  return () => readPackageVersion(pkgPath);
}

/**
 * Peer signaling and zero-plaintext binary relay hub facade.
 * Delegates connection lifecycle, auth admission, relay quota arbitration,
 * NAT/topology tracking, and hosted PWA/telemetry flushing to focused modules.
 */
export class PeerWsHub {
  readonly limiter: PeerRateLimiter;
  readonly preAuthSockets: Set<WebSocket>;
  readonly preAuthCountByIp: Map<string, number>;

  private readonly store: GatewayStore;
  private readonly relayAuthority: RelayAuthority | undefined;
  private readonly trustedProxies: readonly ParsedCidr[];
  private readonly now: () => number;
  private readonly stunPorts: (() => { primaryPort: number; altPort: number | null } | null) | null;
  private readonly gatewayVersionProvider: () => string | null;
  private readonly hostedPwa: PeerWsHubOptions['hostedPwa'];
  private readonly onUnhandledUpgrade: PeerWsHubOptions['onUnhandledUpgrade'];
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  private readonly hasPingIntervalOverride: boolean;
  private readonly hasPongTimeoutOverride: boolean;
  private readonly hasMaxTargetBufferedOverride: boolean;
  private readonly hasPreAuthTimeoutOverride: boolean;
  private readonly hasMaxPreAuthSocketsOverride: boolean;
  private readonly hasMaxPreAuthPerIpOverride: boolean;

  private forceRelay = false;
  private forceRelayLoaded = false;
  private peerTuning: PeerTuningSettings = { ...DEFAULT_PEER_TUNING };
  private advancedTuningLoaded = false;
  private startupSettingsLoadPromise: Promise<void> | null = null;
  private rateTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private closePromise: Promise<void> | null = null;
  private closed = false;

  private readonly connections: HubConnectionManager;
  private readonly auth: HubAuthAdmission;
  private readonly relayQuota: HubRelayQuotaManager;
  private readonly natTopology: HubNatTopologyManager;
  private readonly hostedTelemetry: HubHostedTelemetryManager;

  constructor(options: PeerWsHubOptions) {
    const validated = validateHubOptions(options);
    this.store = options.store;
    this.relayAuthority = options.relayAuthority;
    this.trustedProxies = parseTrustedProxyCidrs(options.trustedProxies);
    this.now = options.now ?? Date.now;
    this.stunPorts = options.stunPorts ?? null;
    this.gatewayVersionProvider = createGatewayVersionProvider(options.gatewayVersion);
    this.hostedPwa = options.hostedPwa;
    this.onUnhandledUpgrade = options.onUnhandledUpgrade;

    this.hasPingIntervalOverride = options.pingIntervalMs !== undefined;
    this.hasPongTimeoutOverride = options.pongTimeoutMs !== undefined;
    this.hasMaxTargetBufferedOverride = options.maxTargetBufferedBytes !== undefined;
    this.hasPreAuthTimeoutOverride = options.preAuthTimeoutMs !== undefined;
    this.hasMaxPreAuthSocketsOverride = options.maxPreAuthSockets !== undefined;
    this.hasMaxPreAuthPerIpOverride = options.maxPreAuthPerIp !== undefined;

    this.limiter = new PeerRateLimiter({ now: this.now });

    this.connections = new HubConnectionManager({
      now: this.now,
      isClosed: () => this.closed,
      pingIntervalMs: validated.pingIntervalMs,
      pongTimeoutMs: validated.pongTimeoutMs,
      reconnectGraceMs: validated.reconnectGraceMs,
      preAuthTimeoutMs: validated.preAuthTimeoutMs,
      maxPreAuthSockets: validated.maxPreAuthSockets,
      maxPreAuthPerIp: validated.maxPreAuthPerIp,
      onAuth: (ws, message, challengeHex, remoteIp, isAborted) =>
        this.auth.handleAuth(ws, message, challengeHex, remoteIp, isAborted),
      onRelayBinary: (conn, buf) => this.relayQuota.relayBinary(conn, buf),
      onHostedFrame: (networkId, nodeId, buf) => {
        this.hostedPwa?.onHostedFrame(networkId, nodeId, buf);
      },
      onRelayControl: (conn, admission, message) =>
        this.relayQuota.handleRelayControl(conn, admission, message),
      onPathReport: (conn, message) => this.natTopology.handlePathReport(conn, message),
      onRename: (conn, message) => this.natTopology.handleRename(conn, message),
      onRemoveRelayAdmission: (admission) => {
        this.relayAuthority?.remove(admission);
      },
      onRemoveLimiterNode: (networkId, nodeId) => {
        this.limiter.removeNode(networkId, nodeId);
      },
      onPeerDisconnectedHostedPwa: (networkId, nodeId) => {
        this.hostedPwa?.onPeerDisconnected(networkId, nodeId);
      },
      onPublishTopology: (networkId) => {
        void this.natTopology.publishTopology(networkId);
      },
    });
    this.preAuthSockets = this.connections.preAuthSockets;
    this.preAuthCountByIp = this.connections.preAuthCountByIp;

    this.relayQuota = new HubRelayQuotaManager({
      store: this.store,
      limiter: this.limiter,
      relayAuthority: this.relayAuthority,
      relayMeter: options.relayMeter,
      now: this.now,
      maxTargetBufferedBytes: validated.maxTargetBufferedBytes,
      isClosed: () => this.closed,
      getAuthorizedConn: (networkId, nodeId) => this.connections.getAuthorizedConn(networkId, nodeId),
      getNetworkConns: (networkId) => this.connections.conns.get(networkId),
      getAllNetworks: () => this.connections.conns,
      getOwnerDisabledEpoch: (ownerId) => this.auth.getOwnerDisabledEpoch(ownerId),
    });

    this.auth = new HubAuthAdmission({
      store: this.store,
      masterKey: options.masterKey,
      verifyJoinPermit: options.verifyJoinPermit,
      relayAuthority: this.relayAuthority,
      relayMeter: options.relayMeter,
      timestampWindowMs: options.timestampWindowMs ?? TIMESTAMP_WINDOW_MS,
      reconnectGraceMs: validated.reconnectGraceMs,
      wireCompatLevel: options.wireCompatRange?.level ?? GATEWAY_WIRE_COMPAT_LEVEL,
      minClientWireCompatLevel: options.wireCompatRange?.minClientLevel ?? GATEWAY_WIRE_COMPAT_LEVEL,
      maxClientWireCompatLevel: options.wireCompatRange?.maxClientLevel ?? GATEWAY_WIRE_COMPAT_LEVEL,
      now: this.now,
      isClosed: () => this.closed,
      getGatewayVersion: () => this.getGatewayVersion(),
      getLatestKnownPluginVersion: options.getLatestKnownPluginVersion ?? null,
      getStunPorts: () => this.stunPorts?.() ?? null,
      getForceRelay: () => this.forceRelay,
      getPeerTuning: () => this.peerTuning,
      ensureStartupSettingsLoaded: () => this.ensureStartupSettingsLoaded(),
      ensureHostedPwaWelcomeLoaded: () => this.hostedTelemetry.ensureHostedPwaWelcomeLoaded(),
      getCachedHostedPwaWelcome: () => this.hostedTelemetry.getCachedHostedPwaWelcome(),
      allocateConnSeq: () => this.connections.allocateConnSeq(),
      getNetworkConns: (networkId) => this.connections.conns.get(networkId),
      getAllNetworks: () => this.connections.conns,
      getAuthorizedConn: (networkId, nodeId) => this.connections.getAuthorizedConn(networkId, nodeId),
      setAuthorizedConn: (conn) => this.connections.setAuthorizedConn(conn),
      getReconnectingEntries: () => this.connections.reconnecting,
      getHangingConns: () => this.connections.hanging,
      getPausedConns: () => this.connections.pausedConns,
      assignContinuity: (conn) => this.connections.assignContinuity(conn),
      finishReconnectGrace: (key, notify, type) => this.connections.finishReconnectGrace(key, notify, type),
      replaceExisting: (networkId, nodeId) => this.connections.replaceExisting(networkId, nodeId),
      killConn: (conn, reason) => this.connections.killConn(conn, reason),
      startConnHeartbeat: (conn) => this.connections.startConnHeartbeat(conn),
      broadcast: (networkId, message, excludeNodeId, audience) =>
        this.connections.broadcast(networkId, message, excludeNodeId, audience),
      recordNetworkOwner: (networkId, ownerId) => this.relayQuota.recordNetworkOwner(networkId, ownerId),
      prewarmOwnerQuota: (networkId) => this.relayQuota.prewarmOwnerQuota(networkId),
      onUserDisabledQuotaCleanup: (userId) => this.relayQuota.onUserDisabled(userId),
      onRelayCatalog: (conn, admission) =>
        this.relayQuota.handleRelayControl(conn, admission, { type: 'relay-catalog' }),
      onPublishTopology: (networkId) => {
        void this.natTopology.publishTopology(networkId);
      },
    });

    this.natTopology = new HubNatTopologyManager({
      store: this.store,
      limiter: this.limiter,
      relayAuthority: this.relayAuthority,
      getTopologyExtension: options.hostedPwa?.getTopologyExtension,
      isClosed: () => this.closed,
      getForceRelay: () => this.forceRelay,
      setForceRelay: (next) => {
        const unchanged = this.forceRelayLoaded && this.forceRelay === next;
        this.forceRelay = next;
        this.forceRelayLoaded = true;
        return !unchanged;
      },
      getStunPorts: () => this.stunPorts?.() ?? null,
      getCachedNetworkLimits: (networkId) => this.auth.getCachedNetworkLimits(networkId),
      getAuthorizedConn: (networkId, nodeId) => this.connections.getAuthorizedConn(networkId, nodeId),
      getNetworkConns: (networkId) => this.connections.conns.get(networkId),
      getAllNetworks: () => this.connections.conns,
      getHangingConn: (key) => this.connections.hanging.get(key),
      getPausedConn: (key) => this.connections.pausedConns.get(key),
      bumpMemberEpoch: (networkId, nodeId) => {
        this.auth.bumpMemberEpoch(networkId, nodeId);
      },
      finishReconnectGrace: (key, notify, type) => this.connections.finishReconnectGrace(key, notify, type),
      promoteHangingConn: (event) => this.auth.promoteHangingConn(event),
      promoteHeldPausedConn: (event) => this.auth.promoteHeldPausedConn(event),
      demoteToPaused: (conn) => this.connections.demoteToPaused(conn),
      killConn: (conn, reason) => this.connections.killConn(conn, reason),
      broadcast: (networkId, message, excludeNodeId) =>
        this.connections.broadcast(networkId, message, excludeNodeId),
      networkLiveRelayKbps: (networkId, precomputedPrimaryKbps) =>
        this.relayQuota.networkLiveRelayKbps(networkId, precomputedPrimaryKbps),
    });

    this.hostedTelemetry = new HubHostedTelemetryManager({
      store: this.store,
      limiter: this.limiter,
      relayMeter: options.relayMeter,
      hostedPwa: options.hostedPwa,
      now: this.now,
      isClosed: () => this.closed,
      getAuthorizedConn: (networkId, nodeId) => this.connections.getAuthorizedConn(networkId, nodeId),
      getAllNetworks: () => this.connections.conns,
      broadcast: (networkId, message) => this.connections.broadcast(networkId, message),
      getSubscribedNetworkIds: () => this.natTopology.getSubscribedNetworkIds(),
      onPublishTopology: (networkId) => {
        void this.natTopology.publishTopology(networkId);
      },
      snapshotPendingNat: () => this.natTopology.snapshotPendingNat(),
      confirmFlushedNat: (batch) => this.natTopology.confirmFlushedNat(batch),
      pendingNatCount: () => this.natTopology.pendingNatCount(),
      reconcileFlushedBytes: (byteBatch, seenAtIso) =>
        this.relayQuota.reconcileFlushedBytes(byteBatch, seenAtIso),
    });

    this.hostedTelemetry.refreshHostedPwaWelcome();
    this.startBackgroundLoadersAndTimers(options);
  }

  private startBackgroundLoadersAndTimers(options: PeerWsHubOptions): void {
    void this.store
      .getSettings()
      .then((settings) => {
        if (!this.closed) this.relayQuota.setRateKbps(settings.relayRateKbps);
      })
      .catch(() => {
        /* Fallback to default rate until settings hook updates it. */
      });

    this.startupSettingsLoadPromise = this.loadExtendedSettingsOnce();

    const rateTickMs = options.rateTickMs === undefined ? 3000 : options.rateTickMs;
    if (rateTickMs !== null && rateTickMs > 0) {
      this.rateTimer = setInterval(() => this.natTopology.tickRates(), rateTickMs);
      this.rateTimer.unref?.();
    }
    const flushMs = options.flushMs === undefined ? 5000 : options.flushMs;
    if (flushMs !== null && flushMs > 0) {
      this.flushTimer = setInterval(() => {
        void this.flushTelemetry().catch(() => {
          /* Retry on next periodic tick. */
        });
      }, flushMs);
      this.flushTimer.unref?.();
    }
  }

  private loadExtendedSettingsOnce(): Promise<void> {
    return this.store
      .getExtendedSettings()
      .then((ext) => {
        if (this.closed) return;
        if (!this.forceRelayLoaded) {
          this.forceRelay = ext.forceRelay;
          this.forceRelayLoaded = true;
        }
        if (!this.advancedTuningLoaded) {
          this.applyStartupAdvancedTuning(parseStoredAdvancedTuning(ext.advancedTuningJson));
          this.advancedTuningLoaded = true;
        }
      })
      .catch(() => {
        /* Keep defaults and retry lazily during handleAuth. */
      })
      .finally(() => {
        this.startupSettingsLoadPromise = null;
      });
  }

  private applyStartupAdvancedTuning(tuning: AdvancedTuningSettings): void {
    const gw = tuning.gateway;
    if (!this.hasMaxTargetBufferedOverride) {
      this.relayQuota.maxTargetBufferedBytes = gw.wsMaxTargetBufferedKib * 1024;
    }
    if (!this.hasPingIntervalOverride) {
      this.connections.pingIntervalMs = gw.wsPingIntervalMs;
    }
    if (!this.hasPongTimeoutOverride) {
      this.connections.pongTimeoutMs = gw.wsPongTimeoutMs;
    }
    if (!this.hasPreAuthTimeoutOverride) {
      this.connections.preAuthTimeoutMs = gw.preAuthTimeoutMs;
    }
    if (!this.hasMaxPreAuthSocketsOverride) {
      this.connections.maxPreAuthSockets = gw.maxPreAuthSockets;
    }
    if (!this.hasMaxPreAuthPerIpOverride) {
      this.connections.maxPreAuthPerIp = gw.maxPreAuthPerIp;
    }
    this.relayQuota.controlRateMaxBytesPerSec = gw.controlRateMaxKbps * 1024;
    this.peerTuning = { ...tuning.peer };
  }

  private async ensureStartupSettingsLoaded(): Promise<void> {
    if (this.forceRelayLoaded && this.advancedTuningLoaded) return;
    if (this.startupSettingsLoadPromise !== null) {
      await this.startupSettingsLoadPromise;
      return;
    }
    this.startupSettingsLoadPromise = this.loadExtendedSettingsOnce();
    await this.startupSettingsLoadPromise;
  }

  private onAdvancedTuningChanged(tuning: AdvancedTuningSettings): void {
    if (this.closed) return;
    const prevPingIntervalMs = this.connections.pingIntervalMs;
    const prevPongTimeoutMs = this.connections.pongTimeoutMs;
    const gw = tuning.gateway;
    this.relayQuota.maxTargetBufferedBytes = gw.wsMaxTargetBufferedKib * 1024;
    this.connections.pingIntervalMs = gw.wsPingIntervalMs;
    this.connections.pongTimeoutMs = gw.wsPongTimeoutMs;
    this.relayQuota.controlRateMaxBytesPerSec = gw.controlRateMaxKbps * 1024;
    this.connections.maxPreAuthPerIp = gw.maxPreAuthPerIp;
    this.connections.maxPreAuthSockets = gw.maxPreAuthSockets;
    this.connections.preAuthTimeoutMs = gw.preAuthTimeoutMs;

    if (prevPingIntervalMs !== this.connections.pingIntervalMs || prevPongTimeoutMs !== this.connections.pongTimeoutMs) {
      this.connections.restartAllHeartbeats();
    }

    const nextPeer = tuning.peer;
    const peerChanged = !this.advancedTuningLoaded || (Object.keys(DEFAULT_PEER_TUNING) as Array<keyof PeerTuningSettings>).some(
      (k) => this.peerTuning[k] !== nextPeer[k],
    );
    this.peerTuning = { ...nextPeer };
    this.advancedTuningLoaded = true;
    if (!peerChanged) return;

    for (const [networkId, net] of this.connections.conns) {
      const first = net.values().next().value;
      const cached = this.auth.getCachedNetworkLimits(networkId);
      const maxPeers = first?.maxPeers ?? cached?.maxPeers ?? 8;
      const peerDirectMaxRttMs = first?.peerDirectMaxRttMs ?? cached?.peerDirectMaxRttMs ?? 300;
      this.connections.broadcast(networkId, {
        type: 'network-updated',
        networkId,
        maxPeers,
        peerDirectMaxRttMs,
        forceRelay: this.forceRelay,
        peerTuning: this.peerTuning,
      });
    }
  }

  private onNetworkDeleted(networkId: string): void {
    this.connections.closeNetworkConnections(networkId, 'network deleted');
    this.natTopology.clearOnNetworkDeleted(networkId);
    this.auth.deleteCachedNetworkLimits(networkId);
    this.limiter.removeNetwork(networkId);
    this.relayQuota.onNetworkDeleted(networkId);
  }

  attach(server: HttpServer, onUnhandledUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): void {
    const unhandledHandler = onUnhandledUpgrade ?? this.onUnhandledUpgrade;
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      let pathname = '';
      try {
        pathname = new URL(req.url ?? '/', 'http://gateway.internal').pathname;
      } catch {
        pathname = '';
      }
      if (pathname !== WS_PATH) {
        if (unhandledHandler !== undefined) {
          unhandledHandler(req, socket, head);
          return;
        }
        socket.destroy();
        return;
      }
      (socket as { setKeepAlive?: (enable: boolean, initialDelay?: number) => unknown }).setKeepAlive?.(true, 10_000);
      const remoteIp = resolvePreAuthClientIp(req, this.trustedProxies);
      this.wss.handleUpgrade(req, socket, head, (ws) => this.setupConnection(ws, remoteIp));
    });
  }

  private get conns() {
    return this.connections.conns;
  }

  private get ownerQuotaByNetwork() {
    return this.relayQuota.ownerQuotaByNetwork;
  }

  private get pendingRelayBytesByOwner() {
    return this.relayQuota.pendingRelayBytesByOwner;
  }

  private get monthlyQuotaDroppedByNetwork() {
    return this.relayQuota.monthlyQuotaDroppedByNetwork;
  }

  private get lastPublishedKbps() {
    return this.natTopology.lastPublishedKbps;
  }

  private tickRates(): void {
    this.natTopology.tickRates();
  }

  private get pingIntervalMs(): number {
    return this.connections.pingIntervalMs;
  }

  private get pongTimeoutMs(): number {
    return this.connections.pongTimeoutMs;
  }

  private get maxTargetBufferedBytes(): number {
    return this.relayQuota.maxTargetBufferedBytes;
  }

  private get preAuthTimeoutMs(): number {
    return this.connections.preAuthTimeoutMs;
  }

  private get maxPreAuthSockets(): number {
    return this.connections.maxPreAuthSockets;
  }

  private get maxPreAuthPerIp(): number {
    return this.connections.maxPreAuthPerIp;
  }

  private setupConnection(ws: WebSocket, remoteIp: string | null): void {
    this.connections.setupConnection(ws, remoteIp);
  }

  private publishTopology(networkId: string): Promise<void> {
    return this.natTopology.publishTopology(networkId);
  }

  close(telemetryBudgetMs = 3_000): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closePromise = this.doClose(telemetryBudgetMs);
    return this.closePromise;
  }

  private async doClose(telemetryBudgetMs: number): Promise<void> {
    this.closed = true;
    if (this.rateTimer !== null) clearInterval(this.rateTimer);
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    this.rateTimer = null;
    this.flushTimer = null;

    this.connections.closeAll();
    for (const client of this.wss.clients) client.terminate();
    this.natTopology.clearOnClose();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await this.hostedTelemetry.finalFlushOnClose(telemetryBudgetMs);
  }

  pendingTelemetrySummary(): { bytes: number; members: number; natObservations: number } {
    return this.hostedTelemetry.pendingTelemetrySummary();
  }

  getGatewayVersion(): string | null {
    return this.gatewayVersionProvider();
  }

  getObservedRecommendedGatewayVersion(): string | null {
    return this.auth.getObservedRecommendedGatewayVersion();
  }

  getRecommendedPluginVersion(networkId?: string, extraPluginVersion?: string | null): string | null {
    return this.auth.getRecommendedPluginVersion(networkId, extraPluginVersion);
  }

  refreshQuota(userId?: string): Promise<void> {
    return this.relayQuota.refreshQuota(userId);
  }

  async evictUser(userId: string): Promise<void> {
    this.auth.onUserDisabled(userId);
  }

  getMonthlyQuotaDroppedCount(networkId?: string): number {
    return this.relayQuota.getMonthlyQuotaDroppedCount(networkId);
  }

  applyNatObservation(record: NatObservation): void {
    this.natTopology.applyNatObservation(record);
  }

  admitStunProbe(networkId: string, nodeId: string, publicKeyHex: string): symbol | null {
    return this.natTopology.admitStunProbe(networkId, nodeId, publicKeyHex);
  }

  getLanEndpoints(networkId: string, nodeId: string): readonly string[] {
    return this.natTopology.getLanEndpoints(networkId, nodeId);
  }

  announceRelayResidence(residence: RelayResidence | null, admission: RelayAdmission): void {
    this.relayQuota.announceRelayResidence(residence, admission);
  }

  readonly hooks: GatewayHooks = {
    onMemberChanged: (event: MemberChangedEvent) => this.natTopology.onMemberChanged(event),
    onNetworkDeleted: (networkId: string) => this.onNetworkDeleted(networkId),
    onNetworkUpdated: (networkId: string, maxPeers: number, peerDirectMaxRttMs: number) =>
      this.auth.onNetworkUpdated(networkId, maxPeers, peerDirectMaxRttMs),
    onSettingsChanged: (settings) => {
      this.relayQuota.onSettingsChanged(settings.relayRateKbps);
    },
    onForceRelayChanged: (forceRelay: boolean) => this.natTopology.onForceRelayChanged(forceRelay),
    onHostedPwaUpdated: (networkId?: string, nodeId?: string) => this.notifyHostedPwaUpdated(networkId, nodeId),
    onAdvancedTuningChanged: (tuning: AdvancedTuningSettings) => this.onAdvancedTuningChanged(tuning),
    onUserDisabled: (userId: string) => this.auth.onUserDisabled(userId),
  };

  renderTopology(networkId: string): Promise<NetworkTopologySnapshot | null> {
    return this.natTopology.renderTopology(networkId);
  }

  subscribe(networkId: string, cb: (snapshot: NetworkTopologySnapshot) => void): () => void {
    return this.natTopology.subscribe(networkId, cb);
  }

  isPeerOnline(networkId: string, nodeId: string): boolean {
    return this.connections.isPeerOnline(networkId, nodeId);
  }

  sendHostedFrame(networkId: string, nodeId: string, buf: Buffer): boolean {
    return this.hostedTelemetry.sendHostedFrame(networkId, nodeId, buf);
  }

  consumeTunnelTraffic(
    networkId: string,
    nodeId: string,
    bytes: number,
    onLeaseSettled?: (ready: boolean) => void,
  ): { allowed: boolean; retryAfterMs: number; deferred?: boolean; reason?: 'quota' | 'rate' | 'unavailable' } {
    return this.relayQuota.consumeTunnelTraffic(networkId, nodeId, bytes, onLeaseSettled);
  }

  notifyHostedPwaUpdated(networkId?: string, nodeId?: string): void {
    this.hostedTelemetry.notifyHostedPwaUpdated(networkId, nodeId);
  }

  getOnlineCountByNetwork(networkId: string): number {
    return this.connections.getOnlineCountByNetwork(networkId);
  }

  getOnlineCountByUser(userId: string): number {
    return this.connections.getOnlineCountByUser(userId);
  }

  getRelayKbpsByUser(userId: string): number {
    return this.relayQuota.getRelayKbpsByUser(userId);
  }

  getTotalLiveRelayKbps(): number {
    return this.relayQuota.getTotalLiveRelayKbps();
  }

  snapshotRuntimeStats(): RuntimeStatsSnapshot {
    return this.relayQuota.snapshotRuntimeStats();
  }

  flushTelemetry(): Promise<void> {
    return this.hostedTelemetry.flushTelemetry();
  }
}
