import { StoreError, currentUtcYearMonth } from './types.js';
import type { RelayLease, RelayLeaseRequest, RelayUsageBatch } from './types.js';

const ID = /^[A-Za-z0-9_-]{1,96}$/;
const MAX_LEASE_BYTES = 16 * 1024 * 1024;
const LEASE_TTL_MS = 30_000;

export const RELAY_LEDGER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS relay_byte_leases (
    lease_id TEXT PRIMARY KEY,
    relay_id TEXT NOT NULL,
    network_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    year_month TEXT NOT NULL,
    requested_bytes BIGINT NOT NULL,
    granted_bytes BIGINT NOT NULL,
    outstanding_bytes BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS relay_byte_leases_owner_month
    ON relay_byte_leases (owner_id, year_month)`,
  `CREATE TABLE IF NOT EXISTS relay_usage_batches (
    relay_id TEXT NOT NULL,
    boot_id TEXT NOT NULL,
    sequence_no BIGINT NOT NULL,
    lease_id TEXT NOT NULL REFERENCES relay_byte_leases(lease_id) ON DELETE CASCADE,
    data_bytes BIGINT NOT NULL,
    control_bytes BIGINT NOT NULL,
    final_batch INTEGER NOT NULL,
    PRIMARY KEY (relay_id, boot_id, sequence_no)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_usage_batches_lease_id ON relay_usage_batches (lease_id)`,
  `CREATE TABLE IF NOT EXISTS relay_deleted_leases (
    lease_id TEXT PRIMARY KEY,
    relay_id TEXT NOT NULL,
    outstanding_bytes BIGINT NOT NULL,
    closed INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS relay_deleted_batches (
    relay_id TEXT NOT NULL,
    boot_id TEXT NOT NULL,
    sequence_no BIGINT NOT NULL,
    lease_id TEXT NOT NULL REFERENCES relay_deleted_leases(lease_id),
    data_bytes BIGINT NOT NULL,
    control_bytes BIGINT NOT NULL,
    final_batch INTEGER NOT NULL,
    PRIMARY KEY (relay_id, boot_id, sequence_no)
  )`,
  `CREATE TABLE IF NOT EXISTS relay_batch_directions (
    relay_id TEXT NOT NULL,
    boot_id TEXT NOT NULL,
    sequence_no BIGINT NOT NULL,
    day TEXT,
    year_month TEXT,
    network_id TEXT,
    owner_id TEXT,
    outbound_bytes BIGINT NOT NULL,
    inbound_bytes BIGINT NOT NULL,
    PRIMARY KEY (relay_id, boot_id, sequence_no)
  )`,
  `CREATE INDEX IF NOT EXISTS relay_batch_directions_day ON relay_batch_directions (day)`,
  `CREATE INDEX IF NOT EXISTS relay_batch_directions_month ON relay_batch_directions (year_month)`,
  `UPDATE relay_batch_directions SET owner_id = NULL, network_id = NULL
   WHERE (owner_id IS NOT NULL OR network_id IS NOT NULL) AND EXISTS (
     SELECT 1 FROM relay_deleted_batches b
      WHERE b.relay_id = relay_batch_directions.relay_id
        AND b.boot_id = relay_batch_directions.boot_id
        AND b.sequence_no = relay_batch_directions.sequence_no)`,
] as const;

export const RELAY_OPEN_LEASE_INDEX_DDL = `CREATE INDEX IF NOT EXISTS relay_byte_leases_open_owner_month
  ON relay_byte_leases (owner_id, year_month, outstanding_bytes)
  WHERE outstanding_bytes > 0`;

export const SELECT_RELAY_BATCH = `SELECT b.*, d.outbound_bytes, d.inbound_bytes
  FROM (SELECT * FROM relay_usage_batches UNION ALL SELECT * FROM relay_deleted_batches) b
  LEFT JOIN relay_batch_directions d USING (relay_id, boot_id, sequence_no)`;
export const INSERT_RELAY_BATCH_DIRECTIONS = `INSERT INTO relay_batch_directions
  (relay_id, boot_id, sequence_no, day, year_month, network_id, owner_id, outbound_bytes, inbound_bytes)`;

export function relayBatchDirectionValues(input: RelayUsageBatch, lease: Record<string, unknown> | undefined) {
  if (input.outboundBytes === undefined || input.inboundBytes === undefined) return null;
  const day = lease === undefined ? null : new Date(Number(lease.expires_at_ms) - 1).toISOString().slice(0, 10);
  return [
    input.relayId, input.bootId, input.sequence, day,
    lease === undefined ? null : String(lease.year_month),
    lease === undefined ? null : String(lease.network_id),
    lease === undefined ? null : String(lease.owner_id),
    input.outboundBytes, input.inboundBytes,
  ];
}

export const ARCHIVE_RELAY_LEASES = `INSERT INTO relay_deleted_leases (lease_id, relay_id, outstanding_bytes, closed)
  SELECT lease_id, relay_id, outstanding_bytes, closed FROM relay_byte_leases WHERE owner_id = $1`;
export const ARCHIVE_RELAY_BATCHES = `INSERT INTO relay_deleted_batches
  (relay_id, boot_id, sequence_no, lease_id, data_bytes, control_bytes, final_batch)
  SELECT b.relay_id, b.boot_id, b.sequence_no, b.lease_id, b.data_bytes, b.control_bytes, b.final_batch
  FROM relay_usage_batches b JOIN relay_byte_leases l ON l.lease_id = b.lease_id WHERE l.owner_id = $1`;
export const UNLINK_RELAY_DIRECTIONS = `UPDATE relay_batch_directions SET owner_id = NULL, network_id = NULL WHERE owner_id = $1`;

export function checkLeaseRequest(input: RelayLeaseRequest): void {
  if (!ID.test(input.leaseId) || !ID.test(input.networkId) || !ID.test(input.relayId) ||
      !Number.isSafeInteger(input.bytes) || input.bytes < 0 || input.bytes > MAX_LEASE_BYTES) {
    throw new StoreError('relay-ledger-conflict');
  }
}

export function checkUsageBatch(input: RelayUsageBatch): void {
  const { outboundBytes: out, inboundBytes: inbound } = input;
  const total = input.dataBytes + input.controlBytes;
  if (!ID.test(input.relayId) || !ID.test(input.bootId) || !ID.test(input.leaseId) ||
      !Number.isSafeInteger(input.sequence) || input.sequence < 1 ||
      !Number.isSafeInteger(input.dataBytes) || input.dataBytes < 0 ||
      !Number.isSafeInteger(input.controlBytes) || input.controlBytes < 0 || typeof input.final !== 'boolean' ||
      ((out !== undefined || inbound !== undefined) &&
        (out === undefined || inbound === undefined || !Number.isSafeInteger(out) || !Number.isSafeInteger(inbound) ||
         out < 0 || inbound < 0 || !Number.isSafeInteger(total) || inbound > total || out > total - inbound ||
         (out === 0 && inbound === 0))) ||
      (!input.final && input.dataBytes === 0 && input.controlBytes === 0)) {
    throw new StoreError('relay-ledger-conflict');
  }
}

export function relayLeaseWindow(now: number, groupExpiresAt: string | null): { yearMonth: string; expiresAt: number } {
  const yearMonth = currentUtcYearMonth(now);
  const dayMs = 86_400_000;
  const dayEnd = (Math.floor(now / dayMs) + 1) * dayMs;
  const groupEnd = groupExpiresAt === null ? Number.NaN : Date.parse(groupExpiresAt);
  return {
    yearMonth,
    expiresAt: Math.min(now + LEASE_TTL_MS, dayEnd, groupEnd > now ? groupEnd : Infinity),
  };
}

export function balanceForLease(input: RelayLeaseRequest, cap: number | null, used: number, reserved: number): number | null {
  const granted = cap === null ? input.bytes : Math.min(input.bytes, Math.max(0, cap - used - reserved));
  return granted === 0 && input.bytes > 0 ? null : granted;
}

export function readLease(input: RelayLeaseRequest, row: Record<string, unknown>): RelayLease {
  if (input.relayId !== row.relay_id || input.networkId !== row.network_id || input.bytes !== Number(row.requested_bytes)) {
    throw new StoreError('relay-ledger-conflict');
  }
  return {
    leaseId: input.leaseId, relayId: input.relayId, networkId: input.networkId, bytes: Number(row.granted_bytes),
    ownerId: String(row.owner_id), yearMonth: String(row.year_month), expiresAt: Number(row.expires_at_ms),
  };
}

export function readAcknowledgement(input: RelayUsageBatch, row: Record<string, unknown>): RelayUsageBatch {
  if (input.leaseId !== row.lease_id || input.dataBytes !== Number(row.data_bytes) ||
      input.controlBytes !== Number(row.control_bytes) || Number(input.final) !== Number(row.final_batch) ||
      input.outboundBytes !== (row.outbound_bytes == null ? undefined : Number(row.outbound_bytes)) ||
      input.inboundBytes !== (row.inbound_bytes == null ? undefined : Number(row.inbound_bytes))) {
    throw new StoreError('relay-ledger-conflict');
  }
  return { ...input };
}

export function outstandingAfterBatch(input: RelayUsageBatch, lease: Record<string, unknown> | undefined): number {
  if (lease === undefined || lease.relay_id !== input.relayId || Number(lease.closed) !== 0 ||
      input.dataBytes > Number(lease.outstanding_bytes)) {
    throw new StoreError('relay-ledger-conflict');
  }
  return input.final ? 0 : Number(lease.outstanding_bytes) - input.dataBytes;
}
