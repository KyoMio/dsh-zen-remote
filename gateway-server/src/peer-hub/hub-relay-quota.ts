import type { WebSocket } from 'ws';
import { DEFAULT_SETTINGS, currentUtcYearMonth } from '../store/types.js';
import type { GatewayStore, NetworkOwnerQuotaRecord } from '../store/types.js';
import { DEFAULT_ADVANCED_TUNING } from '../store/advanced-tuning.js';
import type { RuntimeStatsSnapshot } from '../http/auth.js';
import {
  RELAY_FRAME_TYPE_HELLO,
  RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES,
  readRelayHeader,
} from './relay-frame.js';
import type { PeerRateLimiter } from './rate-limiter.js';
import type { RelayAdmission, RelayAuthority, RelayResidence } from './relay-authority.js';
import type { RelayUsageMeter } from './relay-usage-meter.js';

const RELAY_FRAME_TYPE_DATA = 0x03;

export interface RelayQuotaConn {
  ws: WebSocket;
  networkId: string;
  ownerId: string;
  nodeId: string;
  state: 'hanging' | 'authorized' | 'paused' | 'closed';
  deviceRole?: 'owner' | 'member' | null;
  stunAdmission: symbol;
  relayAdmission?: RelayAdmission;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
  }
}

/**
 * In-memory snapshot of a network owner's effective relay rate and monthly quota.
 * Lazily loaded on registration or first frame; invalidated on UTC month rollover,
 * group expiration, refreshQuota, or settings updates.
 */
export interface OwnerQuotaSnapshot {
  ownerId: string;
  isAdmin: boolean;
  relayRateKbps: number;
  monthlyRelayQuotaBytes: number | null;
  dbUsedBytes: number;
  yearMonth: string;
  expiresAtMs: number | null;
  seqBeforeRead: number;
  loadGen?: number;
}

export type RelayTrafficDecision =
  | { kind: 'ok'; usedMeter: boolean }
  | { kind: 'defer_or_quota' }
  | { kind: 'quota' }
  | { kind: 'rate' }
  | { kind: 'unavailable' };

export interface HubRelayQuotaDeps {
  store: Pick<GatewayStore, 'resolveNetworkOwnerQuotas'>;
  limiter: PeerRateLimiter;
  relayAuthority: RelayAuthority | undefined;
  relayMeter: RelayUsageMeter | undefined;
  now: () => number;
  maxTargetBufferedBytes: number;
  isClosed: () => boolean;
  getAuthorizedConn: (networkId: string, nodeId: string) => RelayQuotaConn | undefined;
  getNetworkConns: (networkId: string) => ReadonlyMap<string, RelayQuotaConn> | undefined;
  getAllNetworks: () => ReadonlyMap<string, ReadonlyMap<string, RelayQuotaConn>>;
  getOwnerDisabledEpoch: (ownerId: string) => number;
}

export class HubRelayQuotaManager {
  private readonly deps: HubRelayQuotaDeps;
  private rateKbps: number = DEFAULT_SETTINGS.relayRateKbps;
  maxTargetBufferedBytes: number;
  controlRateMaxBytesPerSec: number = DEFAULT_ADVANCED_TUNING.gateway.controlRateMaxKbps * 1024;
  readonly ownerQuotaByNetwork = new Map<string, OwnerQuotaSnapshot>();
  private readonly ownerQuotaLoading = new Map<string, Promise<OwnerQuotaSnapshot | null>>();
  readonly pendingRelayBytesByOwner = new Map<string, number>();
  readonly monthlyQuotaDroppedByNetwork = new Map<string, number>();
  private readonly networkOwnerById = new Map<string, string>();
  private readonly lastDisabledSeqByOwner = new Map<string, number>();
  private readonly quotaLoadGenByNetwork = new Map<string, number>();
  private readonly inFlightFlushes: Array<{
    flushSeq: number;
    yearMonth: string;
    confirmedByOwner: Map<string, number>;
    baselineByOwner?: Map<string, number>;
  }> = [];
  private readonly activeFlushBaselines = new Map<number, Map<string, number>>();
  private userDisabledSeq = 0;
  private flushStartedSeq = 0;
  private nextLoadGen = 0;
  private minValidLoadGen = 0;

  constructor(deps: HubRelayQuotaDeps) {
    this.deps = deps;
    this.maxTargetBufferedBytes = deps.maxTargetBufferedBytes;
  }

  setRateKbps(kbps: number): void {
    this.rateKbps = kbps;
  }

  onSettingsChanged(relayRateKbps: number): void {
    this.rateKbps = relayRateKbps;
    this.minValidLoadGen = ++this.nextLoadGen;
    this.ownerQuotaByNetwork.clear();
  }

  recordNetworkOwner(networkId: string, ownerId: string): void {
    this.networkOwnerById.set(networkId, ownerId);
  }

  prewarmOwnerQuota(networkId: string): void {
    void this.loadOwnerQuota(networkId);
  }

  onNetworkDeleted(networkId: string): void {
    this.quotaLoadGenByNetwork.set(networkId, ++this.nextLoadGen);
    this.ownerQuotaByNetwork.delete(networkId);
    this.monthlyQuotaDroppedByNetwork.delete(networkId);
  }

  onUserDisabled(userId: string): void {
    this.lastDisabledSeqByOwner.set(userId, ++this.userDisabledSeq);
    for (const [networkId, entry] of [...this.ownerQuotaByNetwork]) {
      if (entry.ownerId !== userId) continue;
      this.quotaLoadGenByNetwork.set(networkId, ++this.nextLoadGen);
      this.ownerQuotaByNetwork.delete(networkId);
      this.monthlyQuotaDroppedByNetwork.delete(networkId);
    }
    this.pendingRelayBytesByOwner.delete(userId);
  }

  relayDirection(conn: RelayQuotaConn): 'out' | 'in' {
    if (conn.deviceRole === 'owner') return 'out';
    if (conn.deviceRole === 'member') return 'in';
    const netOwnerId = this.networkOwnerById.get(conn.networkId) ?? this.ownerQuotaByNetwork.get(conn.networkId)?.ownerId;
    return netOwnerId !== undefined && conn.ownerId === netOwnerId ? 'out' : 'in';
  }

  relayBinary(conn: RelayQuotaConn | null, buf: Buffer, allowDefer = true): void {
    if (conn === null || conn.state !== 'authorized') return;
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    const header = readRelayHeader(buf);
    if (header === null || header.srcNodeId !== conn.nodeId || header.dstNodeId === conn.nodeId) return;
    const target = this.deps.getAuthorizedConn(conn.networkId, header.dstNodeId);
    if (target === undefined || target.ws.readyState !== target.ws.OPEN) return;
    const isDataFrame = header.frameType === RELAY_FRAME_TYPE_DATA;
    const isHelloFrame = header.frameType === RELAY_FRAME_TYPE_HELLO;
    if (!isDataFrame && !isHelloFrame && buf.length > RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES) return;
    if (isDataFrame && target.ws.bufferedAmount > this.maxTargetBufferedBytes) return;
    if (!isDataFrame) {
      const maxControlBufferedBytes = Math.max(this.maxTargetBufferedBytes * 2, 1024 * 1024);
      if (target.ws.bufferedAmount > maxControlBufferedBytes) return;
    }
    const traffic = this.authorizeRelayTraffic({
      conn,
      networkId: conn.networkId,
      bytes: buf.length,
      isDataFrame,
      scope: { networkId: conn.networkId, nodeId: conn.nodeId, peerNodeId: header.dstNodeId },
    });
    if (traffic.kind === 'defer_or_quota') {
      if (allowDefer) {
        const sourceAdmission = conn.stunAdmission;
        const targetAdmission = target.stunAdmission;
        if (this.deps.relayMeter?.deferFrame(conn.networkId, buf.length, isDataFrame, () => {
          if (
            conn.stunAdmission !== sourceAdmission ||
            target.stunAdmission !== targetAdmission ||
            this.deps.getAuthorizedConn(conn.networkId, conn.nodeId) !== conn ||
            this.deps.getAuthorizedConn(conn.networkId, target.nodeId) !== target
          ) return;
          this.relayBinary(conn, buf, false);
        })) return;
      }
      this.recordMonthlyQuotaDrop(conn.networkId);
      return;
    }
    if (traffic.kind !== 'ok') return;
    target.ws.send(buf, { binary: true }, () => { /* write failure handled by close event */ });
    if (traffic.usedMeter) return;
    this.recordPendingRelayBytes(conn.networkId, conn.ownerId, buf.length);
  }

  recordMonthlyQuotaDrop(networkId: string): void {
    this.monthlyQuotaDroppedByNetwork.set(
      networkId,
      (this.monthlyQuotaDroppedByNetwork.get(networkId) ?? 0) + 1,
    );
  }

  recordPendingRelayBytes(networkId: string, ownerId: string, bytes: number): void {
    this.networkOwnerById.set(networkId, ownerId);
    this.pendingRelayBytesByOwner.set(
      ownerId,
      (this.pendingRelayBytesByOwner.get(ownerId) ?? 0) + bytes,
    );
  }

  authorizeRelayTraffic(opts: {
    conn: RelayQuotaConn;
    networkId: string;
    bytes: number;
    isDataFrame: boolean;
    scope: { networkId: string; nodeId: string; peerNodeId: string };
  }): RelayTrafficDecision {
    const quota = this.currentOwnerQuota(opts.networkId);
    const meteredQuota =
      quota !== null && !quota.isAdmin && quota.monthlyRelayQuotaBytes !== null ? quota : null;
    let charge: (() => void) | null | undefined;
    try {
      charge = this.deps.relayMeter?.reserveFrame(opts.networkId, opts.bytes, opts.isDataFrame, this.relayDirection(opts.conn));
    } catch (err) {
      console.warn('[gateway] relay usage reserve failed:', err instanceof Error ? err.message : String(err));
      return { kind: 'unavailable' };
    }
    if (charge === null) return { kind: 'defer_or_quota' };
    if (
      this.deps.relayMeter === undefined &&
      opts.isDataFrame &&
      meteredQuota !== null &&
      meteredQuota.monthlyRelayQuotaBytes !== null &&
      meteredQuota.dbUsedBytes + (this.pendingRelayBytesByOwner.get(meteredQuota.ownerId) ?? 0) >=
        meteredQuota.monthlyRelayQuotaBytes
    ) {
      this.recordMonthlyQuotaDrop(opts.networkId);
      return { kind: 'quota' };
    }
    const configuredRateKbps = quota === null ? this.rateKbps : quota.relayRateKbps;
    const distributed = this.deps.relayAuthority?.metersNetwork(opts.networkId) ?? false;
    const effectiveRateKbps =
      distributed && this.deps.relayAuthority !== undefined
        ? this.deps.relayAuthority.rateShare(configuredRateKbps)
        : configuredRateKbps;
    const controlRateBytesPerSec = Math.min(
      this.controlRateMaxBytesPerSec,
      Math.max(64 * 1024, Math.ceil(effectiveRateKbps * 1024 * 0.12)),
    );
    const allowed = opts.isDataFrame
      ? this.deps.limiter.tryRelay(opts.scope, opts.bytes, effectiveRateKbps, distributed)
      : this.deps.limiter.tryRelayControl(opts.scope, opts.bytes, controlRateBytesPerSec);
    if (!allowed) return { kind: 'rate' };
    if (charge !== undefined) {
      try {
        charge();
      } catch (err) {
        console.warn('[gateway] primary relay usage journal failed:', err instanceof Error ? err.message : String(err));
        return { kind: 'unavailable' };
      }
      return { kind: 'ok', usedMeter: true };
    }
    return { kind: 'ok', usedMeter: false };
  }

  consumeTunnelTraffic(
    networkId: string,
    nodeId: string,
    bytes: number,
    onLeaseSettled?: (ready: boolean) => void,
  ): { allowed: boolean; retryAfterMs: number; deferred?: boolean; reason?: 'quota' | 'rate' | 'unavailable' } {
    if (this.deps.isClosed() || bytes <= 0) return { allowed: false, retryAfterMs: 0, reason: 'unavailable' };
    const conn = this.deps.getAuthorizedConn(networkId, nodeId);
    if (conn === undefined || conn.state !== 'authorized') {
      return { allowed: false, retryAfterMs: 0, reason: 'unavailable' };
    }
    const result = this.authorizeRelayTraffic({
      conn,
      networkId,
      bytes,
      isDataFrame: true,
      scope: { networkId, nodeId, peerNodeId: '__pwa__' },
    });
    if (result.kind === 'defer_or_quota') {
      if (onLeaseSettled !== undefined && this.deps.relayMeter?.onLeaseSettled(networkId, true, onLeaseSettled)) {
        return { allowed: false, retryAfterMs: 0, deferred: true };
      }
      this.recordMonthlyQuotaDrop(networkId);
      return { allowed: false, retryAfterMs: 0, reason: 'quota' };
    }
    if (result.kind === 'quota') return { allowed: false, retryAfterMs: 0, reason: 'quota' };
    if (result.kind === 'rate') return { allowed: false, retryAfterMs: 50, reason: 'rate' };
    if (result.kind === 'unavailable') return { allowed: false, retryAfterMs: 0, reason: 'unavailable' };
    if (!result.usedMeter) this.recordPendingRelayBytes(networkId, conn.ownerId, bytes);
    return { allowed: true, retryAfterMs: 0 };
  }

  private buildOwnerQuotaSnapshot(
    record: NetworkOwnerQuotaRecord,
    seqBeforeRead: number,
    loadGen: number,
  ): OwnerQuotaSnapshot {
    const parsedExpiresAt = record.groupExpiresAt !== null ? Date.parse(record.groupExpiresAt) : Number.NaN;
    const expiresAtMs =
      !record.isExpiredFallback && record.groupExpiresAt !== null && Number.isFinite(parsedExpiresAt)
        ? parsedExpiresAt
        : null;
    return {
      ownerId: record.ownerId,
      isAdmin: record.isAdmin,
      relayRateKbps: record.relayRateKbps,
      monthlyRelayQuotaBytes: record.monthlyRelayQuotaBytes,
      dbUsedBytes: record.dbUsedBytes,
      yearMonth: record.yearMonth,
      expiresAtMs,
      seqBeforeRead,
      loadGen,
    };
  }

  private applyInFlightFlushes(snapshot: OwnerQuotaSnapshot): OwnerQuotaSnapshot {
    let cumulativeFloor: number | undefined;
    for (const flush of this.inFlightFlushes) {
      if (flush.yearMonth !== snapshot.yearMonth) continue;
      const delta = flush.confirmedByOwner.get(snapshot.ownerId);
      if (flush.flushSeq === snapshot.seqBeforeRead) {
        if (delta !== undefined && flush.baselineByOwner !== undefined) {
          const base = flush.baselineByOwner.get(snapshot.ownerId) ?? 0;
          cumulativeFloor = Math.max(base, cumulativeFloor ?? 0) + delta;
          if (snapshot.dbUsedBytes < cumulativeFloor) {
            snapshot.dbUsedBytes = cumulativeFloor;
          }
        }
        continue;
      }
      if (flush.flushSeq < snapshot.seqBeforeRead) continue;
      if (delta !== undefined) {
        if (flush.baselineByOwner !== undefined && flush.baselineByOwner.has(snapshot.ownerId)) {
          const base = flush.baselineByOwner.get(snapshot.ownerId) ?? 0;
          cumulativeFloor = Math.max(base, cumulativeFloor ?? 0) + delta;
          if (snapshot.dbUsedBytes < cumulativeFloor) {
            snapshot.dbUsedBytes = cumulativeFloor;
          }
        } else {
          snapshot.dbUsedBytes += delta;
        }
      }
      snapshot.seqBeforeRead = flush.flushSeq;
    }
    return snapshot;
  }

  async loadOwnerQuota(networkId: string): Promise<OwnerQuotaSnapshot | null> {
    const inFlight = this.ownerQuotaLoading.get(networkId);
    if (inFlight !== undefined) return inFlight;
    const loadGen = ++this.nextLoadGen;
    this.quotaLoadGenByNetwork.set(networkId, loadGen);
    let load!: Promise<OwnerQuotaSnapshot | null>;
    load = (async (): Promise<OwnerQuotaSnapshot | null> => {
      try {
        const seqBeforeRead = this.flushStartedSeq;
        const disabledSeqBefore = this.userDisabledSeq;
        const knownOwnerId =
          this.networkOwnerById.get(networkId) ?? this.ownerQuotaByNetwork.get(networkId)?.ownerId;
        const disabledEpochAtRead =
          knownOwnerId !== undefined ? this.deps.getOwnerDisabledEpoch(knownOwnerId) : undefined;
        const resolved = await this.deps.store.resolveNetworkOwnerQuotas([networkId], this.deps.now());
        const record = resolved.get(networkId);
        if (record === undefined) return null;
        this.networkOwnerById.set(networkId, record.ownerId);
        if (
          knownOwnerId === record.ownerId &&
          disabledEpochAtRead !== undefined &&
          this.deps.getOwnerDisabledEpoch(record.ownerId) !== disabledEpochAtRead
        ) {
          return null;
        }
        if ((this.lastDisabledSeqByOwner.get(record.ownerId) ?? 0) > disabledSeqBefore) {
          return null;
        }
        const snapshot = this.applyInFlightFlushes(
          this.buildOwnerQuotaSnapshot(record, seqBeforeRead, loadGen),
        );
        this.storeOwnerQuota(networkId, snapshot);
        return snapshot;
      } catch {
        return null;
      } finally {
        if (this.ownerQuotaLoading.get(networkId) === load) {
          this.ownerQuotaLoading.delete(networkId);
        }
        if (this.ownerQuotaLoading.size === 0) {
          this.inFlightFlushes.length = 0;
        }
      }
    })();
    this.ownerQuotaLoading.set(networkId, load);
    return load;
  }

  storeOwnerQuota(networkId: string, snapshot: OwnerQuotaSnapshot | null): void {
    if (snapshot === null || this.deps.isClosed()) return;
    if (snapshot.loadGen !== undefined) {
      if (snapshot.loadGen < this.minValidLoadGen) return;
      const latestGen = this.quotaLoadGenByNetwork.get(networkId) ?? 0;
      if (snapshot.loadGen < latestGen) return;
    }
    const existing = this.ownerQuotaByNetwork.get(networkId);
    if (existing !== undefined) {
      if (existing === snapshot) return;
      if (
        existing.loadGen !== undefined &&
        snapshot.loadGen !== undefined &&
        existing.loadGen > snapshot.loadGen
      ) {
        return;
      }
      if (
        existing.ownerId === snapshot.ownerId &&
        existing.yearMonth === snapshot.yearMonth &&
        existing.seqBeforeRead > snapshot.seqBeforeRead &&
        existing.dbUsedBytes > snapshot.dbUsedBytes
      ) {
        snapshot = {
          ...snapshot,
          dbUsedBytes: existing.dbUsedBytes,
          seqBeforeRead: existing.seqBeforeRead,
        };
      }
    }
    this.ownerQuotaByNetwork.set(networkId, { ...snapshot });
  }

  currentOwnerQuota(networkId: string): OwnerQuotaSnapshot | null {
    const cached = this.ownerQuotaByNetwork.get(networkId);
    if (cached !== undefined) {
      const expired =
        currentUtcYearMonth(this.deps.now()) !== cached.yearMonth ||
        (cached.expiresAtMs !== null && this.deps.now() >= cached.expiresAtMs);
      if (!expired) return cached;
      this.ownerQuotaByNetwork.delete(networkId);
    }
    void this.loadOwnerQuota(networkId);
    return null;
  }

  async refreshQuota(userId?: string): Promise<void> {
    const targetSet = new Set<string>();
    const disabledEpochByOwner = new Map<string, number>();
    for (const [networkId, entry] of this.ownerQuotaByNetwork) {
      if (userId === undefined || entry.ownerId === userId) {
        targetSet.add(networkId);
        this.networkOwnerById.set(networkId, entry.ownerId);
        if (!disabledEpochByOwner.has(entry.ownerId)) {
          disabledEpochByOwner.set(entry.ownerId, this.deps.getOwnerDisabledEpoch(entry.ownerId));
        }
      }
    }
    for (const networkId of this.ownerQuotaLoading.keys()) {
      const knownOwnerId = this.networkOwnerById.get(networkId);
      if (userId === undefined || knownOwnerId === userId) {
        targetSet.add(networkId);
        if (knownOwnerId !== undefined && !disabledEpochByOwner.has(knownOwnerId)) {
          disabledEpochByOwner.set(knownOwnerId, this.deps.getOwnerDisabledEpoch(knownOwnerId));
        }
      }
    }
    const targets = [...targetSet];
    if (targets.length === 0) return;

    const loadGen = ++this.nextLoadGen;
    const seqBeforeRead = this.flushStartedSeq;
    const disabledSeqBefore = this.userDisabledSeq;
    for (const networkId of targets) {
      this.quotaLoadGenByNetwork.set(networkId, loadGen);
    }

    const batchPromise: Promise<Map<string, OwnerQuotaSnapshot>> = (async () => {
      const snapshots = new Map<string, OwnerQuotaSnapshot>();
      let resolved: Map<string, NetworkOwnerQuotaRecord>;
      try {
        resolved = await this.deps.store.resolveNetworkOwnerQuotas(targets, this.deps.now());
      } catch {
        return snapshots;
      }
      if (this.deps.isClosed()) return snapshots;
      for (const networkId of targets) {
        const record = resolved.get(networkId);
        if (record === undefined) continue;
        this.networkOwnerById.set(networkId, record.ownerId);
        const epochBefore = disabledEpochByOwner.get(record.ownerId);
        if (epochBefore !== undefined && this.deps.getOwnerDisabledEpoch(record.ownerId) !== epochBefore) {
          continue;
        }
        if ((this.lastDisabledSeqByOwner.get(record.ownerId) ?? 0) > disabledSeqBefore) {
          continue;
        }
        const snapshot = this.applyInFlightFlushes(
          this.buildOwnerQuotaSnapshot(record, seqBeforeRead, loadGen),
        );
        snapshots.set(networkId, snapshot);
        this.storeOwnerQuota(networkId, snapshot);
      }
      return snapshots;
    })();

    const perNetworkPromises = new Map<string, Promise<OwnerQuotaSnapshot | null>>();
    for (const networkId of targets) {
      const p = batchPromise.then((snapshots) => snapshots.get(networkId) ?? null);
      perNetworkPromises.set(networkId, p);
      this.ownerQuotaLoading.set(networkId, p);
    }

    try {
      await batchPromise;
    } finally {
      for (const [networkId, p] of perNetworkPromises) {
        if (this.ownerQuotaLoading.get(networkId) === p) {
          this.ownerQuotaLoading.delete(networkId);
        }
      }
      if (this.ownerQuotaLoading.size === 0) {
        this.inFlightFlushes.length = 0;
      }
    }
  }

  getMonthlyQuotaDroppedCount(networkId?: string): number {
    if (networkId === undefined) {
      let total = 0;
      for (const count of this.monthlyQuotaDroppedByNetwork.values()) total += count;
      return total;
    }
    return this.monthlyQuotaDroppedByNetwork.get(networkId) ?? 0;
  }

  handleRelayControl(conn: RelayQuotaConn, admission: RelayAdmission, message: Record<string, unknown>): void {
    const authority = this.deps.relayAuthority;
    if (authority === undefined) return;
    if (message['type'] === 'relay-catalog') {
      sendJson(conn.ws, { type: 'relay-catalog', relays: authority.catalog(admission), residences: authority.residences(admission) });
      return;
    }
    const relayId = message['relayId'];
    const purpose = message['purpose'];
    const requestId = message['requestId'];
    if (
      typeof relayId !== 'string' ||
      (purpose !== 'send' && purpose !== 'receive') ||
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,48}$/.test(requestId)
    ) return;
    const ticket = authority.issue(admission, relayId, purpose, this.relayDirection(conn));
    sendJson(conn.ws, { type: 'relay-ticket', requestId, ticket });
  }

  announceRelayResidence(residence: RelayResidence | null, admission: RelayAdmission): void {
    const message = { type: 'relay-residence', nodeId: admission.nodeId, residence };
    for (const conn of this.deps.getNetworkConns(admission.networkId)?.values() ?? []) {
      if (conn.relayAdmission !== undefined) sendJson(conn.ws, message);
    }
  }

  beginTelemetryFlush(seenAtIso?: string): number {
    const flushId = ++this.flushStartedSeq;
    const yearMonth = seenAtIso !== undefined ? seenAtIso.slice(0, 7) : undefined;
    const baselineByOwner = new Map<string, number>();
    for (const entry of this.ownerQuotaByNetwork.values()) {
      if (yearMonth !== undefined && entry.yearMonth !== yearMonth) continue;
      const prev = baselineByOwner.get(entry.ownerId);
      if (prev === undefined || entry.dbUsedBytes > prev) {
        baselineByOwner.set(entry.ownerId, entry.dbUsedBytes);
      }
    }
    this.activeFlushBaselines.set(flushId, baselineByOwner);
    return flushId;
  }

  endTelemetryFlush(flushId: number): void {
    this.activeFlushBaselines.delete(flushId);
  }

  reconcileFlushedBytes(
    byteBatch: ReadonlyArray<{ networkId: string; bytes: number }>,
    seenAtIso: string,
    flushId?: number,
  ): void {
    const flushSeq = flushId ?? ++this.flushStartedSeq;
    const baselineByOwner = flushId !== undefined ? this.activeFlushBaselines.get(flushId) : undefined;
    const confirmedByNetwork = new Map<string, number>();
    for (const item of byteBatch) {
      confirmedByNetwork.set(item.networkId, (confirmedByNetwork.get(item.networkId) ?? 0) + item.bytes);
    }
    const confirmedByOwner = new Map<string, number>();
    for (const [networkId, bytes] of confirmedByNetwork) {
      const ownerId = this.networkOwnerById.get(networkId) ?? this.ownerQuotaByNetwork.get(networkId)?.ownerId;
      if (ownerId === undefined) continue;
      confirmedByOwner.set(ownerId, (confirmedByOwner.get(ownerId) ?? 0) + bytes);
    }
    for (const [ownerId, delta] of confirmedByOwner) {
      const pending = this.pendingRelayBytesByOwner.get(ownerId);
      if (pending === undefined) continue;
      const next = pending - delta;
      if (next > 0) this.pendingRelayBytesByOwner.set(ownerId, next);
      else this.pendingRelayBytesByOwner.delete(ownerId);
    }
    const yearMonth = seenAtIso.slice(0, 7);
    if (this.ownerQuotaLoading.size > 0 && confirmedByOwner.size > 0) {
      this.inFlightFlushes.push({ flushSeq, yearMonth, confirmedByOwner, baselineByOwner });
    }
    for (const entry of this.ownerQuotaByNetwork.values()) {
      const delta = confirmedByOwner.get(entry.ownerId);
      if (delta === undefined || entry.yearMonth !== yearMonth) continue;
      if (entry.seqBeforeRead < flushSeq) {
        if (baselineByOwner !== undefined && baselineByOwner.has(entry.ownerId)) {
          const floor = (baselineByOwner.get(entry.ownerId) ?? 0) + delta;
          if (entry.dbUsedBytes < floor) entry.dbUsedBytes = floor;
        } else {
          entry.dbUsedBytes += delta;
        }
        entry.seqBeforeRead = flushSeq;
      } else if (entry.seqBeforeRead === flushSeq && baselineByOwner !== undefined) {
        const floor = (baselineByOwner.get(entry.ownerId) ?? 0) + delta;
        if (entry.dbUsedBytes < floor) entry.dbUsedBytes = floor;
      }
    }
  }

  networkLiveRelayKbps(networkId: string, precomputedPrimaryKbps?: number): number {
    return precomputedPrimaryKbps ?? this.deps.limiter.liveRelayKbpsByNetwork(networkId);
  }

  getRelayKbpsByUser(userId: string): number {
    const allNetworks = this.deps.getAllNetworks();
    if (allNetworks.size === 0) return 0;
    const ratesByNetwork = this.deps.limiter.snapshotAllNetworkRates();
    let total = 0;
    for (const [networkId, net] of allNetworks) {
      const owned = [...net.values()].some((conn) => conn.ownerId === userId);
      if (owned) total += this.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
    }
    return total;
  }

  getTotalLiveRelayKbps(): number {
    const allNetworks = this.deps.getAllNetworks();
    if (allNetworks.size === 0) return 0;
    const ratesByNetwork = this.deps.limiter.snapshotAllNetworkRates();
    let total = 0;
    for (const networkId of allNetworks.keys()) {
      total += this.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
    }
    return total;
  }

  snapshotRuntimeStats(): RuntimeStatsSnapshot {
    const allNetworks = this.deps.getAllNetworks();
    const ratesByNetwork = this.deps.limiter.snapshotAllNetworkRates();
    let totalOnlineDevices = 0;
    let totalLiveRelayKbps = 0;
    const onlineByUser = new Map<string, number>();
    const relayKbpsByUser = new Map<string, number>();
    for (const [networkId, net] of allNetworks) {
      const networkRate = this.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
      totalLiveRelayKbps += networkRate;
      let firstOwner: string | null = null;
      let ownersForNet: Set<string> | null = null;
      for (const conn of net.values()) {
        totalOnlineDevices += 1;
        onlineByUser.set(conn.ownerId, (onlineByUser.get(conn.ownerId) ?? 0) + 1);
        if (firstOwner === null) {
          firstOwner = conn.ownerId;
        } else if (firstOwner !== conn.ownerId) {
          if (ownersForNet === null) ownersForNet = new Set([firstOwner]);
          ownersForNet.add(conn.ownerId);
        }
      }
      if (networkRate <= 0) continue;
      if (ownersForNet !== null) {
        for (const ownerId of ownersForNet) {
          relayKbpsByUser.set(ownerId, (relayKbpsByUser.get(ownerId) ?? 0) + networkRate);
        }
      } else if (firstOwner !== null) {
        relayKbpsByUser.set(firstOwner, (relayKbpsByUser.get(firstOwner) ?? 0) + networkRate);
      }
    }
    return { totalOnlineDevices, totalLiveRelayKbps, onlineByUser, relayKbpsByUser };
  }
}
