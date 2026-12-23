import {
  INSERT_RELAY_BATCH_DIRECTIONS,
  SELECT_RELAY_BATCH,
  balanceForLease,
  checkLeaseRequest,
  checkUsageBatch,
  outstandingAfterBatch,
  readAcknowledgement,
  readLease,
  relayBatchDirectionValues,
  relayLeaseWindow,
} from '../relay-ledger.js';
import { mapUserRow, nowIso, str, toNum } from '../row-mappers.js';
import type { SqlExecutor } from '../sql-dialect.js';
import { StoreError } from '../types.js';
import type {
  RelayLease,
  RelayLeaseRequest,
  RelayLedgerTotals,
  RelayUsageBatch,
  TelemetryUpdate,
} from '../types.js';
import { resolveEffectiveGroupOn } from './group-quota-repo.js';

export async function reserveRelayLease(
  executor: SqlExecutor,
  input: RelayLeaseRequest,
  nowMs = Date.now(),
): Promise<RelayLease | null> {
  checkLeaseRequest(input);
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const findLease = () => tx.queryOne('SELECT * FROM relay_byte_leases WHERE lease_id = $1', [input.leaseId]);
    const existing = await findLease();
    if (existing !== undefined) return readLease(input, existing);
    const archived = await tx.queryOne('SELECT relay_id FROM relay_deleted_leases WHERE lease_id = $1', [
      input.leaseId,
    ]);
    if (archived !== undefined) {
      if (archived.relay_id !== input.relayId) throw new StoreError('relay-ledger-conflict');
      return null;
    }
    const network = await tx.queryOne('SELECT owner_id FROM networks WHERE id = $1', [input.networkId]);
    if (network === undefined) throw new StoreError('network-not-found');
    const ownerId = str(network.owner_id);
    const row = await tx.queryOne(`SELECT * FROM users WHERE id = $1${dialect.forKeyShare}`, [ownerId]);
    if (row === undefined) throw new StoreError('user-not-found');
    const user = mapUserRow(row);
    if (!user.active) return null;
    const { group, isExpiredFallback } = await resolveEffectiveGroupOn(
      tx,
      dialect,
      user.groupId,
      user.groupExpiresAt,
      nowMs,
    );
    const { yearMonth, expiresAt } = relayLeaseWindow(nowMs, isExpiredFallback ? null : user.groupExpiresAt);
    if (dialect.kind === 'pg') {
      await tx.execute('INSERT INTO monthly_relay_usage (user_id, year_month) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
        ownerId,
        yearMonth,
      ]);
    }
    const usage = await tx.queryOne(
      `SELECT ${dialect.castBigIntAsText('relay_bytes')} AS relay_bytes FROM monthly_relay_usage WHERE user_id = $1 AND year_month = $2${dialect.forUpdate}`,
      [ownerId, yearMonth],
    );
    if (dialect.kind === 'pg') {
      const concurrentlyIssued = await findLease();
      if (concurrentlyIssued !== undefined) return readLease(input, concurrentlyIssued);
    }
    const reserved = await tx.queryOne(
      `SELECT ${dialect.castBigIntAsText('COALESCE(SUM(outstanding_bytes), 0)')} AS bytes FROM relay_byte_leases WHERE owner_id = $1 AND year_month = $2`,
      [ownerId, yearMonth],
    );
    const granted = balanceForLease(
      input,
      user.role === 'admin' ? null : group.monthlyRelayQuotaBytes,
      Number(usage?.relay_bytes ?? 0),
      toNum(reserved?.bytes ?? 0),
    );
    if (granted === null) return null;
    const inserted = await tx.query(
      `INSERT INTO relay_byte_leases
         (lease_id, relay_id, network_id, owner_id, year_month, requested_bytes, granted_bytes, outstanding_bytes, expires_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
       ON CONFLICT (lease_id) DO NOTHING
       RETURNING lease_id`,
      [input.leaseId, input.relayId, input.networkId, ownerId, yearMonth, input.bytes, granted, expiresAt],
    );
    if (inserted.rows.length === 0) {
      const winner = await findLease();
      if (winner === undefined) throw new StoreError('relay-ledger-conflict');
      return readLease(input, winner);
    }
    return { ...input, bytes: granted, ownerId, yearMonth, expiresAt };
  });
}

export async function settleRelayBatch(
  executor: SqlExecutor,
  input: RelayUsageBatch,
): Promise<RelayUsageBatch> {
  checkUsageBatch(input);
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const batchKey = [input.relayId, input.bootId, input.sequence];
    await dialect.acquireAdvisoryLock(tx, JSON.stringify(batchKey));
    const findBatch = () =>
      tx.queryOne(`${SELECT_RELAY_BATCH} WHERE b.relay_id = $1 AND b.boot_id = $2 AND b.sequence_no = $3`, batchKey);
    if (dialect.kind === 'pg') {
      await tx.execute(
        'SELECT id FROM users WHERE id = (SELECT owner_id FROM relay_byte_leases WHERE lease_id = $1) FOR KEY SHARE',
        [input.leaseId],
      );
    }
    const lease = await tx.queryOne(
      `SELECT * FROM relay_byte_leases WHERE lease_id = $1${dialect.forUpdate}`,
      [input.leaseId],
    );
    const existing = await findBatch();
    if (existing !== undefined) return readAcknowledgement(input, existing);
    const deleted = lease === undefined;
    const ledgerLease =
      lease ??
      (await tx.queryOne(`SELECT * FROM relay_deleted_leases WHERE lease_id = $1${dialect.forUpdate}`, [
        input.leaseId,
      ]));
    const outstanding = outstandingAfterBatch(input, ledgerLease);
    const inserted = await tx.query(
      `INSERT INTO ${deleted ? 'relay_deleted_batches' : 'relay_usage_batches'}
         (relay_id, boot_id, sequence_no, lease_id, data_bytes, control_bytes, final_batch)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (relay_id, boot_id, sequence_no) DO NOTHING
       RETURNING lease_id`,
      [...batchKey, input.leaseId, input.dataBytes, input.controlBytes, Number(input.final)],
    );
    if (inserted.rows.length === 0) {
      const winner = await findBatch();
      if (winner === undefined) throw new StoreError('relay-ledger-conflict');
      return readAcknowledgement(input, winner);
    }
    const direction = relayBatchDirectionValues(input, lease);
    if (direction !== null) {
      await tx.execute(`${INSERT_RELAY_BATCH_DIRECTIONS} VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, direction);
    }
    await tx.execute(
      `UPDATE ${deleted ? 'relay_deleted_leases' : 'relay_byte_leases'} SET outstanding_bytes = $1, closed = $2 WHERE lease_id = $3`,
      [outstanding, Number(input.final), input.leaseId],
    );
    if (!deleted && input.dataBytes > 0) {
      await tx.execute(
        `INSERT INTO monthly_relay_usage (user_id, year_month, relay_bytes) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, year_month) DO UPDATE SET relay_bytes = monthly_relay_usage.relay_bytes + EXCLUDED.relay_bytes`,
        [str(lease.owner_id), str(lease.year_month), input.dataBytes],
      );
    }
    return { ...input };
  });
}

export async function getRelayLedgerTotals(
  executor: SqlExecutor,
  ownerId: string,
  yearMonth: string,
): Promise<RelayLedgerTotals> {
  const { dialect } = executor;
  const row = await executor.queryOne(
    `SELECT
       COALESCE((SELECT ${dialect.castBigIntAsText('relay_bytes')} FROM monthly_relay_usage WHERE user_id = $1 AND year_month = $2), ${dialect.kind === 'sqlite' ? "'0'" : '0'}) AS data_bytes,
       ${dialect.castBigIntAsText('(SELECT COALESCE(SUM(outstanding_bytes), 0) FROM relay_byte_leases WHERE owner_id = $1 AND year_month = $2)')} AS reserved_bytes,
       ${dialect.castBigIntAsText('(SELECT COALESCE(SUM(b.control_bytes), 0) FROM relay_usage_batches b JOIN relay_byte_leases l ON l.lease_id = b.lease_id WHERE l.owner_id = $1 AND l.year_month = $2)')} AS control_bytes`,
    [ownerId, yearMonth],
  );
  return {
    dataBytes: Number(row?.data_bytes ?? 0),
    controlBytes: Number(row?.control_bytes ?? 0),
    reservedBytes: Number(row?.reserved_bytes ?? 0),
  };
}

export async function flushMemberTelemetry(executor: SqlExecutor, updates: TelemetryUpdate[]): Promise<void> {
  if (updates.length === 0) return;
  if (executor.dialect.kind === 'pg') {
    await flushMemberTelemetryPgBulk(executor, updates);
    return;
  }
  await flushMemberTelemetryRowByRow(executor, updates);
}

async function flushMemberTelemetryRowByRow(executor: SqlExecutor, updates: TelemetryUpdate[]): Promise<void> {
  await executor.inTransaction(async (tx) => {
    const ownerCache = new Map<string, string | null>();
    for (const update of updates) {
      await tx.execute(
        `UPDATE network_members SET
           cumulative_relay_bytes = cumulative_relay_bytes + $1,
           last_ip = COALESCE($2, last_ip),
           nat_type = COALESCE($3, nat_type),
           last_seen_at = COALESCE($4, last_seen_at)
         WHERE network_id = $5 AND node_id = $6`,
        [
          update.relayBytesDelta ?? 0,
          update.lastIp ?? null,
          update.natType ?? null,
          update.lastSeenAt ?? null,
          update.networkId,
          update.nodeId,
        ],
      );
      const delta = update.relayBytesDelta ?? 0;
      if (delta <= 0 || update.relayBytesSettledSeparately === true) continue;
      let ownerId = ownerCache.get(update.networkId);
      if (ownerId === undefined) {
        const ownerRow = await tx.queryOne('SELECT owner_id FROM networks WHERE id = $1', [update.networkId]);
        ownerId = ownerRow === undefined ? null : str(ownerRow.owner_id);
        ownerCache.set(update.networkId, ownerId);
      }
      if (ownerId === null) continue;
      const yearMonth = (update.lastSeenAt ?? nowIso()).slice(0, 7);
      await tx.execute(
        `INSERT INTO monthly_relay_usage (user_id, year_month, relay_bytes) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, year_month) DO UPDATE SET relay_bytes = monthly_relay_usage.relay_bytes + EXCLUDED.relay_bytes`,
        [ownerId, yearMonth, delta],
      );
    }
  });
}

async function flushMemberTelemetryPgBulk(executor: SqlExecutor, updates: TelemetryUpdate[]): Promise<void> {
  const batchNowIso = new Date().toISOString();
  const batchNowYearMonth = batchNowIso.slice(0, 7);

  const memberMap = new Map<string, CoalescedMemberTelemetry>();
  const usageMap = new Map<string, AggregatedMonthlyUsage>();

  for (const update of updates) {
    const lastSeenAt = update.lastSeenAt;
    const yearMonth =
      lastSeenAt !== undefined && lastSeenAt !== null ? telemetryYearMonth(lastSeenAt) : batchNowYearMonth;
    const delta = telemetryDeltaToBigInt(update.relayBytesDelta ?? 0);
    const memberKey = `${update.networkId}\0${update.nodeId}`;
    const existing = memberMap.get(memberKey);
    if (existing === undefined) {
      memberMap.set(memberKey, {
        networkId: update.networkId,
        nodeId: update.nodeId,
        relayBytesDelta: delta,
        lastIp: update.lastIp ?? null,
        natType: update.natType ?? null,
        lastSeenAt: lastSeenAt ?? null,
      });
    } else {
      existing.relayBytesDelta += delta;
      if (update.lastIp !== undefined && update.lastIp !== null) {
        existing.lastIp = update.lastIp;
      }
      if (update.natType !== undefined && update.natType !== null) {
        if (existing.natType === null || VALID_NAT_TYPES.has(existing.natType)) {
          existing.natType = update.natType;
        }
      }
      if (lastSeenAt !== undefined && lastSeenAt !== null) {
        existing.lastSeenAt = lastSeenAt;
      }
    }

    if (delta > 0n && update.relayBytesSettledSeparately !== true) {
      const usageKey = `${update.networkId}\0${yearMonth}`;
      const existingUsage = usageMap.get(usageKey);
      if (existingUsage === undefined) {
        usageMap.set(usageKey, {
          networkId: update.networkId,
          yearMonth,
          relayBytes: delta,
        });
      } else {
        existingUsage.relayBytes += delta;
      }
    }
  }

  const memberRows = [...memberMap.values()].sort(
    (a, b) => compareText(a.networkId, b.networkId) || compareText(a.nodeId, b.nodeId),
  );
  const networkIds: string[] = [];
  const nodeIds: string[] = [];
  const relayBytesDeltas: string[] = [];
  const lastIps: Array<string | null> = [];
  const natTypes: Array<string | null> = [];
  const lastSeenAts: Array<string | null> = [];
  for (const row of memberRows) {
    networkIds.push(row.networkId);
    nodeIds.push(row.nodeId);
    relayBytesDeltas.push(row.relayBytesDelta.toString());
    lastIps.push(row.lastIp);
    natTypes.push(row.natType);
    lastSeenAts.push(row.lastSeenAt);
  }

  const usageRows = [...usageMap.values()].sort(
    (a, b) => compareText(a.networkId, b.networkId) || compareText(a.yearMonth, b.yearMonth),
  );
  const usageNetworkIds: string[] = [];
  const usageYearMonths: string[] = [];
  const usageRelayBytes: string[] = [];
  for (const row of usageRows) {
    usageNetworkIds.push(row.networkId);
    usageYearMonths.push(row.yearMonth);
    usageRelayBytes.push(row.relayBytes.toString());
  }

  await executor.inTransaction(async (tx) => {
    await tx.execute(
      `WITH locked AS MATERIALIZED (
         SELECT m.network_id, m.node_id
         FROM network_members AS m
         JOIN unnest($1::text[], $2::text[]) AS k(network_id, node_id)
           ON m.network_id = k.network_id AND m.node_id = k.node_id
         ORDER BY m.network_id, m.node_id
         FOR UPDATE
       )
       UPDATE network_members AS m SET
         cumulative_relay_bytes = m.cumulative_relay_bytes + v.relay_bytes_delta,
         last_ip = COALESCE(v.last_ip, m.last_ip),
         nat_type = COALESCE(v.nat_type, m.nat_type),
         last_seen_at = COALESCE(v.last_seen_at, m.last_seen_at)
       FROM unnest(
         $1::text[],
         $2::text[],
         $3::bigint[],
         $4::text[],
         $5::text[],
         $6::timestamptz[]
       ) AS v(network_id, node_id, relay_bytes_delta, last_ip, nat_type, last_seen_at)
       JOIN locked AS l ON l.network_id = v.network_id AND l.node_id = v.node_id
       WHERE m.network_id = l.network_id AND m.node_id = l.node_id`,
      [networkIds, nodeIds, relayBytesDeltas, lastIps, natTypes, lastSeenAts],
    );

    if (usageRows.length > 0) {
      await tx.execute(
        `INSERT INTO monthly_relay_usage (user_id, year_month, relay_bytes)
         SELECT n.owner_id, u.year_month, SUM(u.relay_bytes)::bigint
         FROM unnest($1::text[], $2::text[], $3::bigint[]) AS u(network_id, year_month, relay_bytes)
         JOIN networks AS n ON n.id = u.network_id
         GROUP BY n.owner_id, u.year_month
         ORDER BY n.owner_id, u.year_month
         ON CONFLICT (user_id, year_month) DO UPDATE
         SET relay_bytes = monthly_relay_usage.relay_bytes + EXCLUDED.relay_bytes`,
        [usageNetworkIds, usageYearMonths, usageRelayBytes],
      );
    }
  });
}

const VALID_NAT_TYPES: ReadonlySet<string> = new Set(['cone', 'symmetric', 'public', 'unknown']);

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function telemetryDeltaToBigInt(delta: number): bigint {
  if (!Number.isSafeInteger(delta) || delta < 0) {
    throw new RangeError(`invalid relayBytesDelta: must be a non-negative safe integer, received ${String(delta)}`);
  }
  return BigInt(delta);
}

const STRICT_LAST_SEEN_AT =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?$/;

function telemetryYearMonth(lastSeenAt: string): string {
  if (typeof lastSeenAt !== 'string' || lastSeenAt.length === 0) {
    throw new RangeError('invalid lastSeenAt timestamp: must be a non-empty parseable timestamp');
  }
  const match = STRICT_LAST_SEEN_AT.exec(lastSeenAt);
  if (match === null) {
    throw new RangeError(`invalid lastSeenAt timestamp format: ${lastSeenAt}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1) {
    throw new RangeError(`lastSeenAt has an out-of-range year: ${lastSeenAt}`);
  }
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year);
  calendarDate.setUTCMonth(month - 1);
  calendarDate.setUTCDate(day);
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() + 1 !== month ||
    calendarDate.getUTCDate() !== day
  ) {
    throw new RangeError(`lastSeenAt is not a real calendar date: ${lastSeenAt}`);
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) {
      throw new RangeError(`lastSeenAt has an out-of-range time: ${lastSeenAt}`);
    }
  }
  if (match[7] !== undefined) {
    const offsetHour = Number(match[7]);
    const offsetMinute = Number(match[8]);
    if (offsetHour > 15 || offsetMinute > 59) {
      throw new RangeError(`lastSeenAt has an out-of-range timezone offset: ${lastSeenAt}`);
    }
  }
  const ms = Date.parse(lastSeenAt);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`invalid lastSeenAt timestamp: ${lastSeenAt}`);
  }
  const yearMonth = new Date(ms).toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth)) {
    throw new RangeError(`lastSeenAt timestamp does not yield a valid YYYY-MM month: ${lastSeenAt}`);
  }
  return yearMonth;
}

interface CoalescedMemberTelemetry {
  networkId: string;
  nodeId: string;
  relayBytesDelta: bigint;
  lastIp: string | null;
  natType: string | null;
  lastSeenAt: string | null;
}

interface AggregatedMonthlyUsage {
  networkId: string;
  yearMonth: string;
  relayBytes: bigint;
}
