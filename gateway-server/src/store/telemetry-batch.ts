// Shared telemetry batch validation and deterministic coalescing for SqliteStore and PgStore.
import type { TelemetryUpdate } from './types.js';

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

interface PreparedTelemetryBatch {
  memberRows: CoalescedMemberTelemetry[];
  usageRows: AggregatedMonthlyUsage[];
}

const VALID_NAT_TYPES: ReadonlySet<string> = new Set(['cone', 'symmetric', 'public', 'unknown']);

const STRICT_LAST_SEEN_AT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?$/;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateTelemetryDelta(delta: number): void {
  // Reject non-integers, negative numbers, and unsafe integers before opening any transaction
  // so member and monthly accounting never diverge or lose precision.
  if (!Number.isSafeInteger(delta) || delta < 0) {
    throw new RangeError(`invalid relayBytesDelta: must be a non-negative safe integer, received ${String(delta)}`);
  }
}

function telemetryDeltaToBigInt(delta: number): bigint {
  validateTelemetryDelta(delta);
  return BigInt(delta);
}

function telemetryYearMonth(lastSeenAt: string): string {
  if (typeof lastSeenAt !== 'string' || lastSeenAt.length === 0) {
    throw new RangeError('invalid lastSeenAt timestamp: must be a non-empty parseable timestamp');
  }
  // Date.parse silently rolls invalid calendar dates like 2026-02-29 / 2026-04-31 into the next
  // month and accepts leading whitespace or signed years; validate the exact calendar/time first.
  const match = STRICT_LAST_SEEN_AT.exec(lastSeenAt);
  if (match === null) {
    throw new RangeError(`invalid lastSeenAt timestamp format: ${lastSeenAt}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // PostgreSQL timestamptz rejects year 0000 and offsets beyond ±15:59; reject early before coalescing
  // so an invalid earlier entry is never masked by a valid later duplicate.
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

/**
 * Validate and deterministically coalesce a telemetry batch before opening a DB transaction.
 * Entries omitting lastSeenAt share one entry-time UTC year-month snapshot so a batch never
 * splits across a month boundary while flushing.
 */
export function prepareTelemetryBatch(
  updates: ReadonlyArray<TelemetryUpdate>,
  nowMs: number = Date.now(),
): PreparedTelemetryBatch {
  // Coalesce duplicate (networkId, nodeId) entries deterministically while aggregating monthly
  // usage per original update so cross-month entries and relayBytesSettledSeparately flags
  // preserve exact sequential semantics.
  const memberMap = new Map<string, CoalescedMemberTelemetry>();
  const usageMap = new Map<string, AggregatedMonthlyUsage>();
  // Reuse the last validated timestamp within a batch (ws-hub assigns one ISO timestamp per flush).
  let lastValidatedAt: string | undefined;
  let lastValidatedYearMonth = '';
  let batchNowYearMonth: string | undefined;

  for (const update of updates) {
    const lastSeenAt = update.lastSeenAt;
    // Validate every non-null lastSeenAt before coalescing so duplicates cannot hide invalid timestamps.
    let yearMonth: string | undefined;
    if (lastSeenAt !== undefined && lastSeenAt !== null) {
      if (lastSeenAt === lastValidatedAt) {
        yearMonth = lastValidatedYearMonth;
      } else {
        yearMonth = telemetryYearMonth(lastSeenAt);
        lastValidatedAt = lastSeenAt;
        lastValidatedYearMonth = yearMonth;
      }
    }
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
        // Keep any invalid natType from an earlier duplicate so the DB CHECK constraint still aborts the batch.
        if (existing.natType === null || VALID_NAT_TYPES.has(existing.natType)) {
          existing.natType = update.natType;
        }
      }
      if (lastSeenAt !== undefined && lastSeenAt !== null) {
        existing.lastSeenAt = lastSeenAt;
      }
    }

    if (delta > 0n && update.relayBytesSettledSeparately !== true) {
      if (yearMonth === undefined) {
        batchNowYearMonth ??= new Date(nowMs).toISOString().slice(0, 7);
        yearMonth = batchNowYearMonth;
      }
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
  const usageRows = [...usageMap.values()].sort(
    (a, b) => compareText(a.networkId, b.networkId) || compareText(a.yearMonth, b.yearMonth),
  );
  return { memberRows, usageRows };
}

/**
 * Validate a telemetry batch and aggregate unsettled monthly usage for SQLite before opening a transaction.
 * SQLite executes member UPDATEs sequentially inside a single write lock, so per-member coalescing and
 * sorting are unnecessary while pre-transaction validation and monthly aggregation keep exact parity with PgStore.
 */
export function prepareSqliteTelemetryBatch(
  updates: ReadonlyArray<TelemetryUpdate>,
  nowMs: number = Date.now(),
): AggregatedMonthlyUsage[] {
  let lastValidatedAt: string | undefined;
  let lastValidatedYearMonth = '';
  let batchNowYearMonth: string | undefined;
  let usageMap: Map<string, AggregatedMonthlyUsage> | undefined;

  for (const update of updates) {
    const lastSeenAt = update.lastSeenAt;
    let yearMonth: string | undefined;
    if (lastSeenAt !== undefined && lastSeenAt !== null) {
      if (lastSeenAt === lastValidatedAt) {
        yearMonth = lastValidatedYearMonth;
      } else {
        yearMonth = telemetryYearMonth(lastSeenAt);
        lastValidatedAt = lastSeenAt;
        lastValidatedYearMonth = yearMonth;
      }
    }
    const rawDelta = update.relayBytesDelta ?? 0;
    validateTelemetryDelta(rawDelta);

    if (rawDelta > 0 && update.relayBytesSettledSeparately !== true) {
      if (yearMonth === undefined) {
        batchNowYearMonth ??= new Date(nowMs).toISOString().slice(0, 7);
        yearMonth = batchNowYearMonth;
      }
      const delta = BigInt(rawDelta);
      usageMap ??= new Map<string, AggregatedMonthlyUsage>();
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

  return usageMap === undefined ? [] : [...usageMap.values()];
}
