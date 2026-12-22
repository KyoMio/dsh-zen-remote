import { randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { RelayLease, RelayLeaseRequest, RelayUsageBatch } from '../store/types.js';

interface MeterBackend {
  reserve(input: RelayLeaseRequest): Promise<RelayLease | null>;
  settle(input: RelayUsageBatch): Promise<RelayUsageBatch>;
}

interface LocalLease {
  id: string;
  network_id: string;
  requested: number;
  granted: number | null;
  expires_at: number | null;
  data_bytes: number;
  control_bytes: number;
  closing: number;
}

interface LeaseDelta {
  consumed: number;
  dataBytes: number;
  controlBytes: number;
  outboundBytes: number;
  inboundBytes: number;
}

const REQUEST_BYTES = 256 * 1024;
const EARLY_RENEW_BYTES = 16 * 1024;
const MAX_BUFFERED_NETWORKS = 2048;
const MAX_DEFERRED_BYTES = 1024 * 1024;
const MAX_DEFERRED_SLOT_BYTES = 64 * 1024;
const DEFER_TIMEOUT_MS = 2000;
const DEFAULT_CHECKPOINT_EVERY_MS = 250;
const MAX_CONSECUTIVE_WRITE_FAILURES = 5;
const slot = (networkId: string, isData: boolean) => `${networkId}:${Number(isData)}`;

export class RelayUsageMeter {
  readonly #db: DatabaseSync;
  readonly #updateLeaseStmt: StatementSync;
  readonly #bootId = randomUUID();
  readonly #leases = new Map<string, LocalLease>();
  readonly #deltas = new Map<string, LeaseDelta>();
  readonly #loading = new Map<string, Promise<void>>();
  readonly #deferred = new Map<string, { bytes: number; retry: (() => void)[]; timer: ReturnType<typeof setTimeout> }>();
  readonly #retryAfter = new Map<string, number>();
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #checkpointTimer: ReturnType<typeof setInterval>;
  readonly #now: () => number;
  #flush: Promise<void> | undefined;
  #stop = false;
  #broken = false;
  #consecutiveFailures = 0;
  #lastError: string | null = null;
  #deferredBytes = 0;

  constructor(
    path: string,
    private readonly relayId: string,
    private readonly backend: MeterBackend,
    options: { now?: () => number; reportEveryMs?: number; checkpointEveryMs?: number; onError?: (message: string) => void } = {},
  ) {
    this.#now = options.now ?? Date.now;
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS pending_leases (
        id TEXT PRIMARY KEY, network_id TEXT NOT NULL, requested INTEGER NOT NULL,
        granted INTEGER, expires_at INTEGER, consumed INTEGER NOT NULL DEFAULT 0,
        data_bytes INTEGER NOT NULL DEFAULT 0, control_bytes INTEGER NOT NULL DEFAULT 0,
        closing INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pending_batches (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, boot_id TEXT NOT NULL, lease_id TEXT NOT NULL,
        data_bytes INTEGER NOT NULL, control_bytes INTEGER NOT NULL, final INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pending_lease_request ON pending_leases (network_id, requested) WHERE granted IS NULL;
      UPDATE pending_leases SET closing = 1;
    `);
    for (const table of ['pending_leases', 'pending_batches']) {
      const columns = this.#db.prepare(`PRAGMA table_info(${table})`).all();
      for (const column of ['outbound_bytes', 'inbound_bytes']) {
        if (!columns.some((row) => row['name'] === column)) {
          this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
        }
      }
    }
    this.#updateLeaseStmt = this.#db.prepare(`UPDATE pending_leases SET consumed = consumed + ?, data_bytes = data_bytes + ?,
      control_bytes = control_bytes + ?, outbound_bytes = outbound_bytes + ?,
      inbound_bytes = inbound_bytes + ? WHERE id = ?`);
    this.#checkpointTimer = setInterval(() => {
      try {
        this.flushDeltas();
      } catch {
        options.onError?.('relay usage checkpoint is pending');
      }
    }, options.checkpointEveryMs ?? DEFAULT_CHECKPOINT_EVERY_MS);
    this.#checkpointTimer.unref();
    this.#timer = setInterval(() => void this.flush().catch(() => options.onError?.('relay usage report is pending')),
      options.reportEveryMs ?? 2000);
    this.#timer.unref();
  }

  reserveFrame(networkId: string, bytes: number, isData: boolean, direction?: 'out' | 'in'): (() => void) | null {
    if (this.#stop || this.#broken || !Number.isSafeInteger(bytes) || bytes < 1) return null;
    const key = slot(networkId, isData);
    let lease = this.#leases.get(key);
    if (lease !== undefined && (lease.expires_at === null || lease.expires_at <= this.#now())) {
      this.#expire(key, lease);
      lease = undefined;
    }
    const available = lease?.granted ?? 0;
    if (lease === undefined || (isData && available < bytes)) {
      this.#request(networkId, isData);
      return null;
    }
    if (isData && available <= EARLY_RENEW_BYTES) this.#request(networkId, isData);
    const selected = lease;
    return () => {
      if (isData) selected.granted = (selected.granted ?? 0) - bytes;
      let delta = this.#deltas.get(selected.id);
      if (delta === undefined) {
        delta = { consumed: 0, dataBytes: 0, controlBytes: 0, outboundBytes: 0, inboundBytes: 0 };
        this.#deltas.set(selected.id, delta);
      }
      if (isData) {
        delta.consumed += bytes;
        delta.dataBytes += bytes;
      } else {
        delta.controlBytes += bytes;
      }
      if (direction === 'out') delta.outboundBytes += bytes;
      else if (direction === 'in') delta.inboundBytes += bytes;
    };
  }

  /** Flush all buffered in-memory lease byte deltas into SQLite in one transaction. */
  flushDeltas(): void {
    if (this.#deltas.size === 0) return;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      for (const [leaseId, delta] of this.#deltas) {
        this.#updateLeaseStmt.run(
          delta.consumed,
          delta.dataBytes,
          delta.controlBytes,
          delta.outboundBytes,
          delta.inboundBytes,
          leaseId,
        );
      }
      this.#db.exec('COMMIT');
      this.#deltas.clear();
      this.#consecutiveFailures = 0;
      this.#lastError = null;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if the transaction was already aborted by SQLite.
      }
      this.#consecutiveFailures += 1;
      this.#lastError = error instanceof Error ? error.message : String(error);
      if (this.#consecutiveFailures >= MAX_CONSECUTIVE_WRITE_FAILURES) {
        this.#broken = true;
      }
      throw error;
    }
  }

  /** Report whether the local SQLite lease ledger is healthy. */
  isHealthy(): boolean {
    return !this.#stop && !this.#broken && this.#consecutiveFailures < MAX_CONSECUTIVE_WRITE_FAILURES;
  }

  /** Return structured health status for diagnostics and alerting. */
  getHealth(): { healthy: boolean; broken: boolean; consecutiveFailures: number; lastError: string | null } {
    return {
      healthy: this.isHealthy(),
      broken: this.#broken,
      consecutiveFailures: this.#consecutiveFailures,
      lastError: this.#lastError,
    };
  }

  deferFrame(networkId: string, bytes: number, isData: boolean, retry: () => void): boolean {
    const key = slot(networkId, isData);
    const loading = this.#loading.get(key);
    if (this.#stop || loading === undefined || this.#deferredBytes + bytes > MAX_DEFERRED_BYTES) return false;
    let queue = this.#deferred.get(key);
    if ((queue?.bytes ?? 0) + bytes > MAX_DEFERRED_SLOT_BYTES) return false;
    if (queue === undefined) {
      const finish = (ready: boolean): void => {
        if (this.#deferred.get(key) !== waiting) return;
        this.#deferred.delete(key);
        clearTimeout(waiting.timer);
        this.#deferredBytes -= waiting.bytes;
        if (ready && !this.#stop && this.#leases.has(key)) {
          for (const resume of waiting.retry) resume();
        }
        waiting.retry.length = 0;
      };
      const waiting = { bytes: 0, retry: [] as (() => void)[], timer: setTimeout(() => finish(false), DEFER_TIMEOUT_MS) };
      waiting.timer.unref();
      this.#deferred.set(key, waiting);
      void loading.then(() => finish(true), () => finish(false));
      queue = waiting;
    }
    queue.bytes += bytes;
    queue.retry.push(retry);
    this.#deferredBytes += bytes;
    return true;
  }

  /** Invoke `cb(ready)` once an in-flight lease request for `networkId` settles, returning false if none is active. */
  onLeaseSettled(networkId: string, isData: boolean, cb: (ready: boolean) => void): boolean {
    const key = slot(networkId, isData);
    const loading = this.#loading.get(key);
    if (this.#stop || loading === undefined) return false;
    let settled = false;
    const finish = (ready: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cb(ready);
    };
    const timer = setTimeout(() => finish(false), DEFER_TIMEOUT_MS);
    timer.unref();
    void loading.then(
      () => finish(!this.#stop && this.#leases.has(key)),
      () => finish(false),
    );
    return true;
  }

  prepareNetwork(networkId: string, includeData = true): void {
    if (!this.#leases.has(slot(networkId, false))) this.#request(networkId, false);
    if (includeData && !this.#leases.has(slot(networkId, true))) this.#request(networkId, true);
  }

  #expire(key: string, lease: LocalLease): void {
    this.flushDeltas();
    this.#db.prepare('UPDATE pending_leases SET closing = 1 WHERE id = ?').run(lease.id);
    if (this.#leases.get(key) === lease) this.#leases.delete(key);
  }

  #request(networkId: string, isData: boolean): void {
    const key = slot(networkId, isData);
    if (this.#stop || this.#broken || this.#loading.has(key) || this.#loading.size + this.#leases.size >= MAX_BUFFERED_NETWORKS ||
        (this.#retryAfter.get(key) ?? 0) > this.#now()) return;
    const requested = isData ? REQUEST_BYTES : 0;
    if (this.#db.prepare('SELECT id FROM pending_leases WHERE network_id = ? AND requested = ? AND granted IS NULL')
      .get(networkId, requested) !== undefined) return;
    const id = randomUUID();
    this.#db.prepare('INSERT INTO pending_leases (id, network_id, requested) VALUES (?, ?, ?)').run(id, networkId, requested);
    const job = this.#acquire({ id, network_id: networkId, requested, granted: null, expires_at: null, data_bytes: 0, control_bytes: 0, closing: 0 }, true)
      .then((granted) => {
        if (!granted) this.#retryAfter.set(key, this.#now() + 250);
      })
      .catch(() => {
        this.#retryAfter.set(key, this.#now() + 250);
        this.#db.prepare('UPDATE pending_leases SET closing = 1 WHERE id = ?').run(id);
      }).finally(() => {
        this.#loading.delete(key);
      });
    this.#loading.set(key, job);
  }

  async #acquire(row: LocalLease, use: boolean): Promise<boolean> {
    const now = this.#now();
    const lease = await this.backend.reserve({
      leaseId: row.id, relayId: this.relayId, networkId: row.network_id, bytes: row.requested,
    });
    if (lease === null) {
      this.#db.prepare('DELETE FROM pending_leases WHERE id = ?').run(row.id);
      return false;
    }
    if (lease.leaseId !== row.id || lease.relayId !== this.relayId || lease.networkId !== row.network_id ||
        !Number.isSafeInteger(lease.bytes) || lease.bytes < 0 || lease.bytes > row.requested ||
        !Number.isSafeInteger(lease.expiresAt)) throw new Error('unexpected relay lease');
    const expiresAt = Math.min(lease.expiresAt, now + 30_000);
    use = use && !this.#stop && !this.#broken && expiresAt > this.#now();
    this.#db.prepare('UPDATE pending_leases SET granted = ?, expires_at = ?, closing = ? WHERE id = ?')
      .run(lease.bytes, expiresAt, use ? 0 : 1, row.id);
    if (use) {
      const key = slot(row.network_id, row.requested > 0);
      const previous = this.#leases.get(key);
      if (previous !== undefined) this.#expire(key, previous);
      this.#leases.set(key, { ...row, granted: lease.bytes, expires_at: expiresAt });
    }
    return use;
  }

  flush(): Promise<void> {
    if (this.#flush !== undefined) return this.#flush;
    this.#flush = this.#report().finally(() => { this.#flush = undefined; });
    return this.#flush;
  }

  async #report(): Promise<void> {
    this.flushDeltas();
    const now = this.#now();
    for (const [key, lease] of this.#leases) if (this.#stop || (lease.expires_at ?? 0) <= now) this.#expire(key, lease);
    this.flushDeltas();
    for (const [key, retry] of this.#retryAfter) if (retry <= now) this.#retryAfter.delete(key);
    const errors: unknown[] = [];
    const abandoned = this.#db.prepare('SELECT * FROM pending_leases WHERE closing = 1 AND granted IS NULL LIMIT 32').all() as unknown as LocalLease[];
    for (const row of abandoned) {
      try { await this.#acquire(row, false); } catch (error) { errors.push(error); }
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare(`INSERT INTO pending_batches
        (boot_id, lease_id, data_bytes, control_bytes, final, outbound_bytes, inbound_bytes)
        SELECT ?, id, data_bytes, control_bytes, closing, outbound_bytes, inbound_bytes FROM pending_leases
        WHERE granted IS NOT NULL AND (closing = 1 OR data_bytes > 0 OR control_bytes > 0)`).run(this.#bootId);
      this.#db.exec(`DELETE FROM pending_leases WHERE granted IS NOT NULL AND closing = 1;
        UPDATE pending_leases SET data_bytes = 0, control_bytes = 0, outbound_bytes = 0, inbound_bytes = 0
        WHERE granted IS NOT NULL;`);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    const pending = this.#db.prepare('SELECT * FROM pending_batches WHERE sequence > ? ORDER BY sequence LIMIT 1024');
    const blocked = new Set<string>();
    for (let sequence = 0; ;) {
      const rows = pending.all(sequence);
      if (rows.length === 0) break;
      for (const row of rows) {
        sequence = Number(row['sequence']);
        const leaseId = String(row['lease_id']);
        if (blocked.has(leaseId)) continue;
        const dataBytes = Number(row['data_bytes']);
        const outboundBytes = Number(row['outbound_bytes']);
        const inboundBytes = Number(row['inbound_bytes']);
        const batch: RelayUsageBatch = {
          relayId: this.relayId, bootId: String(row['boot_id']), sequence, leaseId,
          dataBytes, controlBytes: Number(row['control_bytes']), final: Number(row['final']) === 1,
          ...(outboundBytes > 0 || inboundBytes > 0 ? { outboundBytes, inboundBytes } : {}),
        };
        try {
          const ack = await this.backend.settle(batch);
          if (ack.leaseId !== batch.leaseId || ack.sequence !== batch.sequence || ack.relayId !== this.relayId ||
              ack.bootId !== batch.bootId || ack.dataBytes !== batch.dataBytes || ack.controlBytes !== batch.controlBytes ||
              ack.final !== batch.final || ack.outboundBytes !== batch.outboundBytes || ack.inboundBytes !== batch.inboundBytes) {
            throw new Error('invalid relay batch acknowledgement');
          }
          this.#db.prepare('DELETE FROM pending_batches WHERE sequence = ?').run(sequence);
        } catch (error) {
          blocked.add(leaseId);
          errors.push(error);
        }
      }
    }
    if (errors.length > 0) throw errors[0];
  }

  async close(): Promise<void> {
    if (this.#stop) return;
    this.#stop = true;
    clearInterval(this.#checkpointTimer);
    clearInterval(this.#timer);
    try {
      await Promise.all(this.#loading.values());
      await this.#flush;
      await this.flush();
    } finally {
      this.#db.close();
    }
  }
}
