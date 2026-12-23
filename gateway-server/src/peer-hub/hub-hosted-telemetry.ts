import type { GatewayStore, TelemetryUpdate } from '../store/types.js';
import type { PeerRateLimiter } from './rate-limiter.js';
import type { RelayUsageMeter } from './relay-usage-meter.js';
import { connKey, sendJson } from './hub-connections.js';
import type { ConnState } from './hub-connections.js';
import type { PendingNatRecord } from './hub-nat-topology.js';

const MAX_CLOSE_FLUSH_ROUNDS = 8;

export interface HostedPwaBridgeHooks {
  getWelcomeSummary: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  onHostedFrame: (networkId: string, nodeId: string, buf: Buffer) => void;
  onPeerDisconnected: (networkId: string, nodeId: string) => void;
}

export interface HubHostedTelemetryDeps {
  store: Pick<GatewayStore, 'flushMemberTelemetry'>;
  limiter: Pick<PeerRateLimiter, 'snapshotAllPending' | 'confirmFlushed'>;
  relayMeter: RelayUsageMeter | undefined;
  hostedPwa: HostedPwaBridgeHooks | undefined;
  now: () => number;
  isClosed: () => boolean;
  getAuthorizedConn: (networkId: string, nodeId: string) => ConnState | undefined;
  getAllNetworks: () => ReadonlyMap<string, ReadonlyMap<string, ConnState>>;
  broadcast: (networkId: string, message: Record<string, unknown>) => void;
  getSubscribedNetworkIds: () => Iterable<string>;
  onPublishTopology: (networkId: string) => void;
  snapshotPendingNat: () => Array<[string, PendingNatRecord]>;
  confirmFlushedNat: (batch: ReadonlyArray<[string, PendingNatRecord]>) => void;
  pendingNatCount: () => number;
  reconcileFlushedBytes: (byteBatch: ReadonlyArray<{ networkId: string; bytes: number }>, seenAtIso: string) => void;
}

export class HubHostedTelemetryManager {
  private readonly deps: HubHostedTelemetryDeps;
  private cachedHostedPwaWelcome: Record<string, unknown> | null = null;
  private flushInFlight: Promise<void> | null = null;
  private flushQueued = false;

  constructor(deps: HubHostedTelemetryDeps) {
    this.deps = deps;
  }

  getCachedHostedPwaWelcome(): Record<string, unknown> | null {
    return this.cachedHostedPwaWelcome;
  }

  async ensureHostedPwaWelcomeLoaded(): Promise<Record<string, unknown> | null> {
    if (this.deps.hostedPwa !== undefined && this.cachedHostedPwaWelcome === null) {
      try {
        this.cachedHostedPwaWelcome = await this.deps.hostedPwa.getWelcomeSummary();
      } catch (err) {
        console.warn('[gateway] hosted pwa welcome summary load failed:', err instanceof Error ? err.message : String(err));
      }
    }
    return this.cachedHostedPwaWelcome;
  }

  sendHostedFrame(networkId: string, nodeId: string, buf: Buffer): boolean {
    if (this.deps.isClosed()) return false;
    const conn = this.deps.getAuthorizedConn(networkId, nodeId);
    if (conn === undefined || conn.state !== 'authorized' || conn.ws.readyState !== conn.ws.OPEN) {
      return false;
    }
    conn.ws.send(buf, { binary: true }, (err) => {
      if (err && !this.deps.isClosed()) {
        console.warn('[gateway] hosted pwa ws send failed:', err instanceof Error ? err.message : String(err));
      }
    });
    return true;
  }

  refreshHostedPwaWelcome(): void {
    if (this.deps.hostedPwa === undefined || this.deps.isClosed()) return;
    void Promise.resolve(this.deps.hostedPwa.getWelcomeSummary())
      .then((summary) => {
        if (!this.deps.isClosed()) this.cachedHostedPwaWelcome = summary;
      })
      .catch((err) => {
        if (!this.deps.isClosed()) {
          console.warn('[gateway] hosted pwa welcome summary refresh failed:', err instanceof Error ? err.message : String(err));
        }
      });
  }

  notifyHostedPwaUpdated(networkId?: string, nodeId?: string): void {
    if (this.deps.isClosed()) return;
    this.refreshHostedPwaWelcome();
    if (networkId !== undefined && nodeId !== undefined) {
      const conn = this.deps.getAuthorizedConn(networkId, nodeId);
      if (conn !== undefined && conn.state === 'authorized') {
        sendJson(conn.ws, { type: 'hosted-pwa-updated' });
      }
      this.deps.onPublishTopology(networkId);
      return;
    }
    if (networkId !== undefined) {
      this.deps.broadcast(networkId, { type: 'hosted-pwa-updated' });
      this.deps.onPublishTopology(networkId);
      return;
    }
    for (const net of this.deps.getAllNetworks().values()) {
      for (const conn of net.values()) {
        if (conn.state === 'authorized') {
          sendJson(conn.ws, { type: 'hosted-pwa-updated' });
        }
      }
    }
    for (const subscribedNetId of this.deps.getSubscribedNetworkIds()) {
      this.deps.onPublishTopology(subscribedNetId);
    }
  }

  pendingTelemetrySummary(): { bytes: number; members: number; natObservations: number } {
    const pending = this.deps.limiter.snapshotAllPending();
    return {
      bytes: pending.reduce((sum, p) => sum + p.bytes, 0),
      members: pending.length,
      natObservations: this.deps.pendingNatCount(),
    };
  }

  private warnIncompleteFinalFlush(reason: string): void {
    const summary = this.pendingTelemetrySummary();
    console.warn(
      `[gateway] final telemetry flush incomplete: ${reason}; unconfirmed: ${summary.bytes} bytes across ${summary.members} members, ${summary.natObservations} NAT observations`,
    );
  }

  async finalFlushOnClose(telemetryBudgetMs: number): Promise<void> {
    const budgetMs = Math.max(1, telemetryBudgetMs);
    let timer: NodeJS.Timeout | undefined;
    let finished = false;
    const timeoutSentinel = Symbol('telemetry-timeout');
    const flushLoop = (async (): Promise<symbol | null> => {
      for (let round = 1; ; round++) {
        if (finished) return null;
        try {
          await this.flushTelemetry();
        } catch (error) {
          if (!finished) {
            const msg = error instanceof Error ? error.message : String(error);
            this.warnIncompleteFinalFlush(`flush failed (${msg})`);
          }
          return null;
        }
        if (finished) return null;
        const pending = this.deps.limiter.snapshotAllPending();
        if (pending.length === 0 && this.deps.pendingNatCount() === 0) return null;
        if (round >= MAX_CLOSE_FLUSH_ROUNDS) {
          if (!finished) {
            this.warnIncompleteFinalFlush(`did not settle after ${MAX_CLOSE_FLUSH_ROUNDS} rounds`);
          }
          return null;
        }
      }
    })();
    try {
      const outcome = await Promise.race([
        flushLoop,
        new Promise<symbol>((resolve) => {
          timer = setTimeout(() => resolve(timeoutSentinel), budgetMs);
          timer.unref?.();
        }),
      ]);
      if (outcome === timeoutSentinel) {
        finished = true;
        this.warnIncompleteFinalFlush(`exceeded ${budgetMs}ms shutdown telemetry budget`);
      }
    } finally {
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  flushTelemetry(): Promise<void> {
    if (this.flushInFlight !== null) {
      this.flushQueued = true;
      return this.flushInFlight;
    }
    const run = (async () => {
      try {
        do {
          this.flushQueued = false;
          await this.doFlushTelemetry();
        } while (this.flushQueued);
      } finally {
        this.flushInFlight = null;
        this.flushQueued = false;
      }
    })();
    this.flushInFlight = run;
    return run;
  }

  private async doFlushTelemetry(): Promise<void> {
    const byteBatch = this.deps.limiter.snapshotAllPending();
    const natBatch = this.deps.snapshotPendingNat();
    const updates = new Map<string, TelemetryUpdate>();
    for (const item of byteBatch) {
      updates.set(connKey(item.networkId, item.nodeId), {
        networkId: item.networkId,
        nodeId: item.nodeId,
        relayBytesDelta: item.bytes,
        ...(this.deps.relayMeter !== undefined ? { relayBytesSettledSeparately: true } : {}),
      });
    }
    for (const [, record] of natBatch) {
      const key = connKey(record.networkId, record.nodeId);
      const existing = updates.get(key) ?? { networkId: record.networkId, nodeId: record.nodeId };
      if (record.natType !== undefined) existing.natType = record.natType;
      if (record.lastIp !== undefined) existing.lastIp = record.lastIp;
      updates.set(key, existing);
    }
    if (updates.size === 0) return;
    const list = [...updates.values()];
    const seenAt = new Date(this.deps.now()).toISOString();
    for (const update of list) {
      update.lastSeenAt = seenAt;
    }
    await this.deps.store.flushMemberTelemetry(list);
    this.deps.limiter.confirmFlushed(byteBatch);
    this.deps.confirmFlushedNat(natBatch);
    this.deps.reconcileFlushedBytes(byteBatch, seenAt);
  }
}
