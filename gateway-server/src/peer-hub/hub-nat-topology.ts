import type { GatewayStore, MemberRecord, NatType, NetworkRecord } from '../store/types.js';
import type {
  MemberChangedEvent,
  NetworkTopologySnapshot,
  TopologyLink,
  TopologyMemberRow,
  TopologyPwaTunnelSummary,
} from '../http/auth.js';
import type { MemberPwaTopologyFields } from '../pwa-tunnel/routes.js';
import { normalizeNodeId } from './peer-crypto.js';
import type { PeerRateLimiter } from './rate-limiter.js';
import type { RelayAuthority } from './relay-authority.js';
import type { NatObservation } from './udp-stun.js';
import {
  PATH_REPORT_PATHS,
  connKey,
  endpointString,
  isValidPortDelta,
  sendJson,
} from './hub-connections.js';
import type { ConnState, PeerReportPath } from './hub-connections.js';

const MAX_PATH_REPORTS_PER_NODE = 64;

export interface PendingNatRecord {
  networkId: string;
  nodeId: string;
  natType?: NatType;
  lastIp?: string;
}

export interface HubNatTopologyDeps {
  store: Pick<GatewayStore, 'getNetwork' | 'listMembers' | 'updateMemberProfile'>;
  limiter: Pick<PeerRateLimiter, 'removeNode' | 'snapshotNetworkRates' | 'snapshotAllNetworkRates'>;
  relayAuthority: Pick<RelayAuthority, 'currentResidence'> | undefined;
  getTopologyExtension?: (networkId: string, members: MemberRecord[]) => Promise<{
    pwaTunnel: TopologyPwaTunnelSummary;
    byNodeId: Map<string, MemberPwaTopologyFields>;
  }>;
  isClosed: () => boolean;
  getForceRelay: () => boolean;
  setForceRelay: (next: boolean) => boolean;
  getStunPorts: () => { primaryPort: number; altPort: number | null } | null;
  getCachedNetworkLimits: (networkId: string) => { maxPeers: number; peerDirectMaxRttMs: number } | undefined;
  getAuthorizedConn: (networkId: string, nodeId: string) => ConnState | undefined;
  getNetworkConns: (networkId: string) => ReadonlyMap<string, ConnState> | undefined;
  getAllNetworks: () => ReadonlyMap<string, ReadonlyMap<string, ConnState>>;
  getHangingConn: (key: string) => ConnState | undefined;
  getPausedConn: (key: string) => ConnState | undefined;
  bumpMemberEpoch: (networkId: string, nodeId: string) => void;
  finishReconnectGrace: (key: string, notify: boolean, type?: 'peer-left' | 'peer-paused') => void;
  promoteHangingConn: (event: MemberChangedEvent) => Promise<void>;
  promoteHeldPausedConn: (event: { networkId: string; nodeId: string }) => Promise<boolean>;
  demoteToPaused: (conn: ConnState) => void;
  killConn: (conn: ConnState, reason: string) => void;
  broadcast: (networkId: string, message: Record<string, unknown>, excludeNodeId?: string) => void;
  networkLiveRelayKbps: (networkId: string, precomputedPrimaryKbps?: number) => number;
}

export class HubNatTopologyManager {
  private readonly deps: HubNatTopologyDeps;
  private readonly pendingNat = new Map<string, PendingNatRecord>();
  private readonly subscribers = new Map<string, Set<(snapshot: NetworkTopologySnapshot) => void>>();
  readonly lastPublishedKbps = new Map<string, number>();
  private readonly topologyPublish = new Map<string, { promise: Promise<void>; dirty: boolean }>();

  constructor(deps: HubNatTopologyDeps) {
    this.deps = deps;
  }

  applyNatObservation(record: NatObservation): void {
    if (this.deps.isClosed() || this.deps.getForceRelay()) return;
    const residence = this.deps.relayAuthority?.currentResidence(record.networkId, record.nodeId);
    if (residence != null ? record.generation !== residence.generation : record.generation !== undefined) return;
    const key = connKey(record.networkId, record.nodeId);
    const conn = this.deps.getAuthorizedConn(record.networkId, record.nodeId) ?? this.deps.getHangingConn(key) ?? null;
    if (conn !== null) {
      const prevEndpoint = endpointString(conn.reflexive);
      const nextReflexive = { ip: record.reflexiveIp, port: record.reflexivePort };
      const nextEndpoint = endpointString(nextReflexive);
      // An unpaired primary-only STUN refresh (or an out-of-order edge report)
      // for the same reflexive endpoint must not downgrade a paired NAT/stride
      // back to unknown or rebroadcast punch coordinates and reset idle backoff.
      if (record.natType === 'unknown' && nextEndpoint === prevEndpoint && conn.natType !== 'unknown') {
        return;
      }
      const prevNatType = conn.natType;
      const prevPortDelta = conn.portDelta;
      conn.natType = record.natType;
      conn.reflexive = nextReflexive;
      conn.portDelta = record.natType === 'symmetric' && isValidPortDelta(record.portDelta)
        ? record.portDelta
        : null;
      const natChanged = conn.natType !== prevNatType || conn.portDelta !== prevPortDelta;
      if (conn.state === 'authorized' && (nextEndpoint !== prevEndpoint || natChanged)) {
        this.broadcastNatPunchCoordinates(record.networkId, conn, nextEndpoint);
      }
    }
    this.pendingNat.set(key, {
      networkId: record.networkId,
      nodeId: record.nodeId,
      natType: record.natType,
      lastIp: record.reflexiveIp,
    });
    void this.publishTopology(record.networkId);
  }

  private broadcastNatPunchCoordinates(networkId: string, conn: ConnState, nextEndpoint: string | null): void {
    for (const other of this.deps.getNetworkConns(networkId)?.values() ?? []) {
      if (other === conn) continue;
      sendJson(other.ws, {
        type: 'punch-coordinate',
        peerNodeId: conn.nodeId,
        publicKeyHex: conn.publicKeyHex,
        lanEndpoints: conn.lanEndpoints,
        reflexiveEndpoint: nextEndpoint,
        natType: conn.natType,
        ...(conn.natType === 'symmetric' ? { portDelta: conn.portDelta } : {}),
        connSeq: conn.connSeq,
        startAfterMs: 20,
      });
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
    }
  }

  admitStunProbe(networkId: string, nodeId: string, publicKeyHex: string): symbol | null {
    if (this.deps.getForceRelay()) return null;
    const conn = this.deps.getAuthorizedConn(networkId, nodeId) ?? this.deps.getHangingConn(connKey(networkId, nodeId));
    return !this.deps.isClosed() && conn !== undefined && conn.state !== 'closed' &&
      conn.ws.readyState === conn.ws.OPEN && conn.publicKeyHex === publicKeyHex ? conn.stunAdmission : null;
  }

  getLanEndpoints(networkId: string, nodeId: string): readonly string[] {
    const conn = this.deps.getAuthorizedConn(networkId, nodeId) ?? this.deps.getHangingConn(connKey(networkId, nodeId));
    return conn?.lanEndpoints ?? [];
  }

  async handleRename(conn: ConnState, message: Record<string, unknown>): Promise<void> {
    if (conn.state !== 'authorized' || typeof message['name'] !== 'string') return;
    const trimmed = message['name'].trim();
    if (trimmed.length < 1 || trimmed.length > 64 || conn.name === trimmed) return;
    conn.name = trimmed;
    try {
      await this.deps.store.updateMemberProfile(conn.networkId, conn.nodeId, { name: trimmed });
    } catch {
      return;
    }
    if (conn.state === 'authorized') {
      this.deps.broadcast(conn.networkId, { type: 'peer-renamed', nodeId: conn.nodeId, name: trimmed }, conn.nodeId);
    }
    void this.publishTopology(conn.networkId);
  }

  handlePathReport(conn: ConnState, message: Record<string, unknown>): void {
    const peers = message['peers'];
    if (!Array.isArray(peers)) return;
    const online = this.deps.getNetworkConns(conn.networkId);
    const next = new Map<string, { path: PeerReportPath; rttMs: number | null }>();
    if (online !== undefined) {
      for (const item of peers) {
        if (next.size >= MAX_PATH_REPORTS_PER_NODE) break;
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as Record<string, unknown>;
        const peerNodeId = normalizeNodeId(entry['peerNodeId']);
        const path = entry['path'];
        const rttMs = entry['rttMs'];
        const rttValid = rttMs === null || (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0);
        if (
          peerNodeId === null || peerNodeId === conn.nodeId ||
          typeof path !== 'string' || !PATH_REPORT_PATHS.includes(path) || !rttValid
        ) {
          continue;
        }
        if (!online.has(peerNodeId)) continue;
        next.set(peerNodeId, { path: path as PeerReportPath, rttMs });
      }
    }
    const changed =
      next.size !== conn.pathReports.size ||
      [...next].some(([peerId, report]) => {
        const old = conn.pathReports.get(peerId);
        return old === undefined || old.path !== report.path || old.rttMs !== report.rttMs;
      });
    conn.pathReports = next;
    if (changed) void this.publishTopology(conn.networkId);
  }

  async onMemberChanged(event: MemberChangedEvent): Promise<void> {
    const key = connKey(event.networkId, event.nodeId);
    if (event.action !== 'rename') {
      this.deps.bumpMemberEpoch(event.networkId, event.nodeId);
      this.deps.finishReconnectGrace(key, true, event.action === 'pause' ? 'peer-paused' : 'peer-left');
    }
    switch (event.action) {
      case 'approve':
      case 'repin': {
        await this.deps.promoteHangingConn(event);
        if (event.action === 'approve') await this.deps.promoteHeldPausedConn(event);
        break;
      }
      case 'reject': {
        const conn = this.deps.getHangingConn(key);
        if (conn === undefined) break;
        this.deps.killConn(conn, 'rejected by administrator');
        void this.publishTopology(event.networkId);
        break;
      }
      case 'pause': {
        const conn = this.deps.getAuthorizedConn(event.networkId, event.nodeId);
        if (conn === undefined) break;
        this.deps.broadcast(event.networkId, { type: 'peer-paused', nodeId: event.nodeId }, event.nodeId);
        this.deps.demoteToPaused(conn);
        void this.publishTopology(event.networkId);
        break;
      }
      case 'resume': {
        await this.deps.promoteHeldPausedConn(event);
        void this.publishTopology(event.networkId);
        break;
      }
      case 'remove': {
        this.deps.limiter.removeNode(event.networkId, event.nodeId);
        const conn = this.deps.getAuthorizedConn(event.networkId, event.nodeId);
        if (conn !== undefined) {
          this.deps.broadcast(event.networkId, { type: 'peer-left', nodeId: event.nodeId }, event.nodeId);
          this.deps.killConn(conn, 'removed from network');
        }
        const hang = this.deps.getHangingConn(key);
        if (hang !== undefined) this.deps.killConn(hang, 'removed from network');
        const paused = this.deps.getPausedConn(key);
        if (paused !== undefined) this.deps.killConn(paused, 'removed from network');
        void this.publishTopology(event.networkId);
        break;
      }
      case 'rename': {
        const nextName = typeof event.name === 'string' && event.name.trim() !== '' ? event.name.trim() : null;
        const conn = this.deps.getAuthorizedConn(event.networkId, event.nodeId);
        if (conn !== undefined) {
          conn.name = nextName;
          if (nextName !== null) {
            this.deps.broadcast(event.networkId, { type: 'peer-renamed', nodeId: event.nodeId, name: nextName }, event.nodeId);
          }
        }
        const hang = this.deps.getHangingConn(key);
        if (hang !== undefined) hang.name = nextName;
        const paused = this.deps.getPausedConn(key);
        if (paused !== undefined) paused.name = nextName;
        void this.publishTopology(event.networkId);
        break;
      }
    }
  }

  onForceRelayChanged(next: boolean): void {
    if (this.deps.isClosed()) return;
    if (!this.deps.setForceRelay(next)) return;
    const stunPorts = !next ? this.deps.getStunPorts() : null;
    for (const [networkId, net] of this.deps.getAllNetworks()) {
      const first = net.values().next().value as ConnState | undefined;
      const cached = this.deps.getCachedNetworkLimits(networkId);
      const maxPeers = first?.maxPeers ?? cached?.maxPeers ?? 8;
      const peerDirectMaxRttMs = first?.peerDirectMaxRttMs ?? cached?.peerDirectMaxRttMs ?? 300;
      this.deps.broadcast(networkId, {
        type: 'network-updated',
        networkId,
        maxPeers,
        peerDirectMaxRttMs,
        forceRelay: next,
        ...(!next && stunPorts !== null ? { stun: stunPorts } : {}),
      });
      if (!next) this.sendPairwisePunchCoordinates([...net.values()]);
    }
  }

  private sendPairwisePunchCoordinates(members: ConnState[]): void {
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const a = members[i]!;
        const b = members[j]!;
        sendJson(a.ws, {
          type: 'punch-coordinate',
          peerNodeId: b.nodeId,
          publicKeyHex: b.publicKeyHex,
          lanEndpoints: b.lanEndpoints,
          reflexiveEndpoint: endpointString(b.reflexive),
          natType: b.natType,
          ...(b.natType === 'symmetric' ? { portDelta: b.portDelta } : {}),
          connSeq: b.connSeq,
          startAfterMs: 20,
        });
        sendJson(b.ws, {
          type: 'punch-coordinate',
          peerNodeId: a.nodeId,
          publicKeyHex: a.publicKeyHex,
          lanEndpoints: a.lanEndpoints,
          reflexiveEndpoint: endpointString(a.reflexive),
          natType: a.natType,
          ...(a.natType === 'symmetric' ? { portDelta: a.portDelta } : {}),
          connSeq: a.connSeq,
          startAfterMs: 20,
        });
      }
    }
  }

  async renderTopology(networkId: string): Promise<NetworkTopologySnapshot | null> {
    let network: NetworkRecord | null;
    try {
      network = await this.deps.store.getNetwork(networkId);
    } catch {
      return null;
    }
    if (network === null) return null;
    const members = await this.deps.store.listMembers(networkId);
    const online = this.deps.getNetworkConns(networkId) ?? new Map<string, ConnState>();
    const rates = this.deps.limiter.snapshotNetworkRates(networkId);
    const topologyExtension =
      this.deps.getTopologyExtension !== undefined
        ? await this.deps.getTopologyExtension(networkId, members).catch((err) => {
            console.warn('[gateway] hosted pwa topology extension failed:', err instanceof Error ? err.message : String(err));
            return undefined;
          })
        : undefined;

    const rows: TopologyMemberRow[] = members.map((member) => {
      const conn = online.get(member.nodeId);
      const pwaFields = topologyExtension?.byNodeId.get(member.nodeId);
      return {
        nodeId: member.nodeId,
        name: member.name,
        note: member.note,
        status: member.status,
        natType: conn?.natType ?? member.natType,
        lastIp: conn?.reflexive?.ip ?? member.lastIp,
        online: conn !== undefined,
        liveRelayKbps: rates.byNodeKbps.get(member.nodeId) ?? 0,
        cumulativeRelayBytes: member.cumulativeRelayBytes,
        lastSeenAt: member.lastSeenAt,
        pluginVersion: conn?.pluginVersion ?? null,
        ...(pwaFields !== undefined ? pwaFields : {}),
      };
    });
    const links: TopologyLink[] = [];
    for (const conn of online.values()) {
      for (const [peerNodeId, report] of conn.pathReports) {
        const pk = conn.nodeId < peerNodeId ? `${networkId}|${conn.nodeId}|${peerNodeId}` : `${networkId}|${peerNodeId}|${conn.nodeId}`;
        links.push({
          srcNodeId: conn.nodeId,
          peerNodeId,
          path: report.path,
          rttMs: report.rttMs,
          liveRelayKbps: rates.byPairKbps.get(pk) ?? 0,
        });
      }
    }
    const pendingRows = rows
      .filter((row) => row.status === 'pending')
      .map((row) => ({ nodeId: row.nodeId, name: row.name, lastIp: row.lastIp }));
    return {
      network: {
        id: network.id,
        name: network.name,
        admissionMode: network.admissionMode,
        maxPeers: network.maxPeers,
      },
      summary: {
        onlineDevices: online.size,
        pendingCount: pendingRows.length,
        totalLiveRelayKbps: rates.totalKbps,
      },
      pending: pendingRows,
      members: rows,
      links,
      ...(topologyExtension !== undefined ? { pwaTunnel: topologyExtension.pwaTunnel } : {}),
    };
  }

  subscribe(networkId: string, cb: (snapshot: NetworkTopologySnapshot) => void): () => void {
    let set = this.subscribers.get(networkId);
    if (set === undefined) {
      set = new Set();
      this.subscribers.set(networkId, set);
    }
    set.add(cb);
    return () => {
      const current = this.subscribers.get(networkId);
      if (current === undefined) return;
      current.delete(cb);
      if (current.size === 0) {
        this.subscribers.delete(networkId);
        this.lastPublishedKbps.delete(networkId);
      }
    };
  }

  publishTopology(networkId: string): Promise<void> {
    if (this.deps.isClosed()) return Promise.resolve();
    const set = this.subscribers.get(networkId);
    if (set === undefined || set.size === 0) return Promise.resolve();
    const existing = this.topologyPublish.get(networkId);
    if (existing !== undefined) {
      existing.dirty = true;
      return existing.promise;
    }
    const state: { promise: Promise<void>; dirty: boolean } = {
      promise: Promise.resolve(),
      dirty: true,
    };
    state.promise = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        void this.drainTopologyPublish(networkId, state).finally(resolve);
      });
    });
    this.topologyPublish.set(networkId, state);
    return state.promise;
  }

  private async drainTopologyPublish(networkId: string, state: { promise: Promise<void>; dirty: boolean }): Promise<void> {
    try {
      while (!this.deps.isClosed() && state.dirty) {
        state.dirty = false;
        const currentSubs = this.subscribers.get(networkId);
        if (currentSubs === undefined || currentSubs.size === 0) break;
        let snapshot: NetworkTopologySnapshot | null;
        try {
          snapshot = await this.renderTopology(networkId);
        } catch {
          continue;
        }
        if (snapshot === null || this.deps.isClosed()) continue;
        const latestSubs = this.subscribers.get(networkId);
        if (latestSubs === undefined || latestSubs.size === 0) continue;
        for (const cb of latestSubs) {
          try {
            cb(snapshot);
          } catch {
            /* isolate failing subscriber */
          }
        }
      }
    } finally {
      if (this.topologyPublish.get(networkId) === state) {
        this.topologyPublish.delete(networkId);
      }
    }
  }

  tickRates(): void {
    if (this.subscribers.size === 0) return;
    const ratesByNetwork = this.deps.limiter.snapshotAllNetworkRates();
    for (const networkId of this.subscribers.keys()) {
      const total = this.deps.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
      const last = this.lastPublishedKbps.get(networkId);
      if (last !== undefined && Math.abs(total - last) < 1e-9) continue;
      this.lastPublishedKbps.set(networkId, total);
      void this.publishTopology(networkId);
    }
  }

  getSubscribedNetworkIds(): Iterable<string> {
    return this.subscribers.keys();
  }

  snapshotPendingNat(): Array<[string, PendingNatRecord]> {
    return [...this.pendingNat];
  }

  confirmFlushedNat(batch: ReadonlyArray<[string, PendingNatRecord]>): void {
    for (const [key, record] of batch) {
      if (this.pendingNat.get(key) === record) this.pendingNat.delete(key);
    }
  }

  pendingNatCount(): number {
    return this.pendingNat.size;
  }

  clearOnNetworkDeleted(networkId: string): void {
    this.subscribers.delete(networkId);
    this.lastPublishedKbps.delete(networkId);
  }

  clearOnClose(): void {
    this.subscribers.clear();
    this.lastPublishedKbps.clear();
  }
}
