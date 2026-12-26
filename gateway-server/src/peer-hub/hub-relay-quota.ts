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

export interface TelemetryFlushToken {
  owners: ReadonlyArray<string>;
  includesUnknownOwner: boolean;
}

const MAX_FLUSH_READ_ATTEMPTS = 4;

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
  private readonly flushEpochByOwner = new Map<string, number>();
  private readonly activeFlushByOwner = new Map<
    string,
    { depth: number; promise: Promise<void>; resolve: () => void }
  >();
  private activeUnknownFlush: { depth: number; promise: Promise<void>; resolve: () => void } | null = null;
  private userDisabledSeq = 0;
  private flushEpochSeq = 0;
  private unknownFlushEpoch = 0;
  private closedSignalResolve: (() => void) | null = null;
  private readonly closedSignalPromise: Promise<void>;
  private closedNotified = false;
  private nextLoadGen = 0;
  private minValidLoadGen = 0;

  constructor(deps: HubRelayQuotaDeps) {
    this.deps = deps;
    this.maxTargetBufferedBytes = deps.maxTargetBufferedBytes;
    this.closedSignalPromise = new Promise<void>((resolve) => {
      this.closedSignalResolve = resolve;
    });
  }

  markClosed(): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    this.closedSignalResolve?.();
    this.closedSignalResolve = null;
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

  private collectActiveFlushPromises(owners: ReadonlySet<string> | null): Promise<void>[] {
    const promises: Promise<void>[] = [];
    if (owners === null) {
      for (const slot of this.activeFlushByOwner.values()) {
        promises.push(slot.promise);
      }
    } else {
      for (const ownerId of owners) {
        const slot = this.activeFlushByOwner.get(ownerId);
        if (slot !== undefined) promises.push(slot.promise);
      }
    }
    if (this.activeUnknownFlush !== null) {
      promises.push(this.activeUnknownFlush.promise);
    }
    return promises;
  }

  private async waitForFlushBarrier(owners: ReadonlySet<string> | null): Promise<void> {
    while (!this.deps.isClosed() && !this.closedNotified) {
      const barriers = this.collectActiveFlushPromises(owners);
      if (barriers.length === 0) return;
      const waitTarget = barriers.length === 1 ? barriers[0]! : Promise.all(barriers);
      await Promise.race([waitTarget, this.closedSignalPromise]);
    }
  }

  private isOwnerFlushedSince(ownerId: string, seqBeforeRead: number): boolean {
    return (this.flushEpochByOwner.get(ownerId) ?? 0) > seqBeforeRead || this.unknownFlushEpoch > seqBeforeRead;
  }

  private commitFallbackSnapshotAfterRetryExhaustion(
    networkId: string,
    record: NetworkOwnerQuotaRecord,
    loadGen: number,
  ): OwnerQuotaSnapshot {
    const currentOwnerEpoch = this.flushEpochByOwner.get(record.ownerId) ?? 0;
    const existing = this.ownerQuotaByNetwork.get(networkId);
    let snapshot = this.buildOwnerQuotaSnapshot(record, currentOwnerEpoch, loadGen);
    if (
      existing !== undefined &&
      existing.ownerId === snapshot.ownerId &&
      existing.yearMonth === snapshot.yearMonth
    ) {
      if (existing.dbUsedBytes > snapshot.dbUsedBytes) {
        snapshot = { ...snapshot, dbUsedBytes: existing.dbUsedBytes };
      }
      if (existing.seqBeforeRead > snapshot.seqBeforeRead) {
        snapshot = { ...snapshot, seqBeforeRead: existing.seqBeforeRead };
      }
    }
    this.storeOwnerQuota(networkId, snapshot);
    return snapshot;
  }

  async loadOwnerQuota(networkId: string): Promise<OwnerQuotaSnapshot | null> {
    if (this.deps.isClosed() || this.closedNotified) return null;
    const inFlight = this.ownerQuotaLoading.get(networkId);
    if (inFlight !== undefined) return inFlight;
    const loadGen = ++this.nextLoadGen;
    this.quotaLoadGenByNetwork.set(networkId, loadGen);
    let settled = false;
    let load!: Promise<OwnerQuotaSnapshot | null>;
    load = (async (): Promise<OwnerQuotaSnapshot | null> => {
      try {
        const disabledSeqBefore = this.userDisabledSeq;
        let knownOwnerId =
          this.networkOwnerById.get(networkId) ?? this.ownerQuotaByNetwork.get(networkId)?.ownerId;
        let disabledEpochAtRead =
          knownOwnerId !== undefined ? this.deps.getOwnerDisabledEpoch(knownOwnerId) : undefined;
        for (let attempt = 0; attempt < MAX_FLUSH_READ_ATTEMPTS; attempt += 1) {
          const barrierOwners = knownOwnerId !== undefined ? new Set([knownOwnerId]) : null;
          if (this.collectActiveFlushPromises(barrierOwners).length > 0) {
            await this.waitForFlushBarrier(barrierOwners);
          }
          if (this.deps.isClosed() || this.closedNotified) return null;
          if (loadGen < this.minValidLoadGen || (this.quotaLoadGenByNetwork.get(networkId) ?? 0) > loadGen) {
            return null;
          }
          const seqBeforeRead = this.flushEpochSeq;
          const resolved = await this.deps.store.resolveNetworkOwnerQuotas([networkId], this.deps.now());
          if (this.deps.isClosed() || this.closedNotified) return null;
          const record = resolved.get(networkId);
          if (record === undefined) return null;
          this.networkOwnerById.set(networkId, record.ownerId);
          if (knownOwnerId === undefined) {
            knownOwnerId = record.ownerId;
            disabledEpochAtRead = this.deps.getOwnerDisabledEpoch(record.ownerId);
          } else if (
            knownOwnerId === record.ownerId &&
            disabledEpochAtRead !== undefined &&
            this.deps.getOwnerDisabledEpoch(record.ownerId) !== disabledEpochAtRead
          ) {
            return null;
          }
          if ((this.lastDisabledSeqByOwner.get(record.ownerId) ?? 0) > disabledSeqBefore) {
            return null;
          }
          if (this.isOwnerFlushedSince(record.ownerId, seqBeforeRead)) {
            if (attempt < MAX_FLUSH_READ_ATTEMPTS - 1) {
              continue;
            }
            const fallbackOwners = new Set([record.ownerId]);
            if (this.collectActiveFlushPromises(fallbackOwners).length > 0) {
              await this.waitForFlushBarrier(fallbackOwners);
            }
            if (this.deps.isClosed() || this.closedNotified) return null;
            if (loadGen < this.minValidLoadGen || (this.quotaLoadGenByNetwork.get(networkId) ?? 0) > loadGen) {
              return null;
            }
            if ((this.lastDisabledSeqByOwner.get(record.ownerId) ?? 0) > disabledSeqBefore) {
              return null;
            }
            return this.commitFallbackSnapshotAfterRetryExhaustion(networkId, record, loadGen);
          }
          const ownerEpoch = this.flushEpochByOwner.get(record.ownerId) ?? 0;
          const snapshot = this.buildOwnerQuotaSnapshot(record, ownerEpoch, loadGen);
          this.storeOwnerQuota(networkId, snapshot);
          return snapshot;
        }
        return null;
      } catch {
        return null;
      } finally {
        settled = true;
        if (this.ownerQuotaLoading.get(networkId) === load) {
          this.ownerQuotaLoading.delete(networkId);
        }
      }
    })();
    if (!settled) {
      this.ownerQuotaLoading.set(networkId, load);
    }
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
    if (this.deps.isClosed() || this.closedNotified) return;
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
    const disabledSeqBefore = this.userDisabledSeq;
    for (const networkId of targets) {
      this.quotaLoadGenByNetwork.set(networkId, loadGen);
    }

    let batchSettled = false;
    const batchPromise: Promise<Map<string, OwnerQuotaSnapshot>> = (async () => {
      const snapshots = new Map<string, OwnerQuotaSnapshot>();
      let remainingTargets = targets;
      try {
        for (let attempt = 0; attempt < MAX_FLUSH_READ_ATTEMPTS && remainingTargets.length > 0; attempt += 1) {
          let barrierOwners: Set<string> | null = new Set<string>();
          for (const networkId of remainingTargets) {
            const ownerId =
              this.networkOwnerById.get(networkId) ?? this.ownerQuotaByNetwork.get(networkId)?.ownerId;
            if (ownerId === undefined) {
              barrierOwners = null;
              break;
            }
            barrierOwners.add(ownerId);
          }
          if (this.collectActiveFlushPromises(barrierOwners).length > 0) {
            await this.waitForFlushBarrier(barrierOwners);
          }
          if (this.deps.isClosed() || this.closedNotified) return snapshots;
          if (
            loadGen < this.minValidLoadGen ||
            remainingTargets.every((id) => (this.quotaLoadGenByNetwork.get(id) ?? 0) > loadGen)
          ) {
            return snapshots;
          }
          const seqBeforeRead = this.flushEpochSeq;
          let resolved: Map<string, NetworkOwnerQuotaRecord>;
          try {
            resolved = await this.deps.store.resolveNetworkOwnerQuotas(remainingTargets, this.deps.now());
          } catch {
            return snapshots;
          }
          if (this.deps.isClosed() || this.closedNotified) return snapshots;

          const retryTargets: string[] = [];
          const fallbackEntries: Array<{ networkId: string; record: NetworkOwnerQuotaRecord }> = [];
          for (const networkId of remainingTargets) {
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
            if (this.isOwnerFlushedSince(record.ownerId, seqBeforeRead)) {
              if (attempt < MAX_FLUSH_READ_ATTEMPTS - 1) {
                retryTargets.push(networkId);
              } else {
                fallbackEntries.push({ networkId, record });
              }
              continue;
            }
            const ownerEpoch = this.flushEpochByOwner.get(record.ownerId) ?? 0;
            const snapshot = this.buildOwnerQuotaSnapshot(record, ownerEpoch, loadGen);
            snapshots.set(networkId, snapshot);
            this.storeOwnerQuota(networkId, snapshot);
          }

          if (fallbackEntries.length > 0) {
            const fallbackOwners = new Set(fallbackEntries.map((item) => item.record.ownerId));
            if (this.collectActiveFlushPromises(fallbackOwners).length > 0) {
              await this.waitForFlushBarrier(fallbackOwners);
            }
            if (this.deps.isClosed() || this.closedNotified) return snapshots;
            for (const { networkId, record } of fallbackEntries) {
              if (loadGen < this.minValidLoadGen || (this.quotaLoadGenByNetwork.get(networkId) ?? 0) > loadGen) {
                continue;
              }
              const epochBefore = disabledEpochByOwner.get(record.ownerId);
              if (epochBefore !== undefined && this.deps.getOwnerDisabledEpoch(record.ownerId) !== epochBefore) {
                continue;
              }
              if ((this.lastDisabledSeqByOwner.get(record.ownerId) ?? 0) > disabledSeqBefore) {
                continue;
              }
              const snapshot = this.commitFallbackSnapshotAfterRetryExhaustion(networkId, record, loadGen);
              snapshots.set(networkId, snapshot);
            }
            return snapshots;
          }

          remainingTargets = retryTargets;
        }
        return snapshots;
      } finally {
        batchSettled = true;
      }
    })();

    const perNetworkPromises = new Map<string, Promise<OwnerQuotaSnapshot | null>>();
    if (!batchSettled) {
      for (const networkId of targets) {
        const p = batchPromise.then((snapshots) => snapshots.get(networkId) ?? null);
        perNetworkPromises.set(networkId, p);
        this.ownerQuotaLoading.set(networkId, p);
      }
    }

    try {
      await batchPromise;
    } finally {
      for (const [networkId, p] of perNetworkPromises) {
        if (this.ownerQuotaLoading.get(networkId) === p) {
          this.ownerQuotaLoading.delete(networkId);
        }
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

  beginTelemetryFlush(byteBatch?: ReadonlyArray<{ networkId: string; bytes: number }>): TelemetryFlushToken {
    const ownerSet = new Set<string>();
    let includesUnknownOwner = false;
    if (byteBatch === undefined || byteBatch.length === 0) {
      includesUnknownOwner = true;
    } else {
      for (const item of byteBatch) {
        const ownerId =
          this.networkOwnerById.get(item.networkId) ?? this.ownerQuotaByNetwork.get(item.networkId)?.ownerId;
        if (ownerId === undefined) {
          includesUnknownOwner = true;
        } else {
          ownerSet.add(ownerId);
        }
      }
    }
    const owners = [...ownerSet];
    for (const ownerId of owners) {
      this.flushEpochByOwner.set(ownerId, ++this.flushEpochSeq);
      const existing = this.activeFlushByOwner.get(ownerId);
      if (existing !== undefined) {
        existing.depth += 1;
      } else {
        let resolve!: () => void;
        const promise = new Promise<void>((res) => {
          resolve = res;
        });
        this.activeFlushByOwner.set(ownerId, { depth: 1, promise, resolve });
      }
    }
    if (includesUnknownOwner) {
      this.unknownFlushEpoch = ++this.flushEpochSeq;
      if (this.activeUnknownFlush !== null) {
        this.activeUnknownFlush.depth += 1;
      } else {
        let resolve!: () => void;
        const promise = new Promise<void>((res) => {
          resolve = res;
        });
        this.activeUnknownFlush = { depth: 1, promise, resolve };
      }
    }
    return { owners, includesUnknownOwner };
  }

  endTelemetryFlush(token?: TelemetryFlushToken): void {
    const owners = token?.owners ?? [];
    for (const ownerId of owners) {
      const slot = this.activeFlushByOwner.get(ownerId);
      if (slot === undefined) continue;
      slot.depth -= 1;
      if (slot.depth <= 0) {
        this.flushEpochByOwner.set(ownerId, ++this.flushEpochSeq);
        this.activeFlushByOwner.delete(ownerId);
        slot.resolve();
      }
    }
    const releaseUnknown = token === undefined ? true : token.includesUnknownOwner;
    if (releaseUnknown && this.activeUnknownFlush !== null) {
      this.activeUnknownFlush.depth -= 1;
      if (this.activeUnknownFlush.depth <= 0) {
        this.unknownFlushEpoch = ++this.flushEpochSeq;
        const slot = this.activeUnknownFlush;
        this.activeUnknownFlush = null;
        slot.resolve();
      }
    }
  }

  reconcileFlushedBytes(
    byteBatch: ReadonlyArray<{ networkId: string; bytes: number }>,
    seenAtIso: string,
  ): void {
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
    const epochByOwner = new Map<string, number>();
    for (const [ownerId, delta] of confirmedByOwner) {
      const pending = this.pendingRelayBytesByOwner.get(ownerId);
      if (pending !== undefined) {
        const next = pending - delta;
        if (next > 0) this.pendingRelayBytesByOwner.set(ownerId, next);
        else this.pendingRelayBytesByOwner.delete(ownerId);
      }
      const ownerEpoch = ++this.flushEpochSeq;
      this.flushEpochByOwner.set(ownerId, ownerEpoch);
      epochByOwner.set(ownerId, ownerEpoch);
    }
    const yearMonth = seenAtIso.slice(0, 7);
    for (const entry of this.ownerQuotaByNetwork.values()) {
      const delta = confirmedByOwner.get(entry.ownerId);
      const ownerEpoch = epochByOwner.get(entry.ownerId);
      if (delta === undefined || ownerEpoch === undefined || entry.yearMonth !== yearMonth) continue;
      if (entry.seqBeforeRead < ownerEpoch) {
        entry.dbUsedBytes += delta;
        entry.seqBeforeRead = ownerEpoch;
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
