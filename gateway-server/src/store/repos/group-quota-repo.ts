import {
  DEFAULT_GROUP_ID,
  StoreError,
  buildSyntheticDefaultGroup,
  currentUtcYearMonth,
  isUserGroupExpired,
  resolveEffectiveGroupFromMap,
  validateGroupInput,
} from '../types.js';
import type {
  CreateUserGroupInput,
  EffectiveUserQuota,
  UpdateUserGroupPatch,
  UserGroupRecord,
} from '../types.js';
import { mapGroupRow, mapUserRow, randomId16, str, toBool, toNum } from '../row-mappers.js';
import type { SqlDialect, SqlExecutor, SqlQueryExecutor } from '../sql-dialect.js';
import { querySettingsOn, writeDefaultQuotasOn } from './settings-repo.js';

export async function listUserGroups(executor: SqlExecutor): Promise<UserGroupRecord[]> {
  const { rows } = await executor.query('SELECT * FROM user_groups ORDER BY is_default DESC, code');
  return rows.map(mapGroupRow);
}

export async function getUserGroup(executor: SqlExecutor, id: string): Promise<UserGroupRecord | null> {
  const row = await executor.queryOne('SELECT * FROM user_groups WHERE id = $1', [id]);
  return row === undefined ? null : mapGroupRow(row);
}

export async function getUserGroupByCode(executor: SqlExecutor, code: string): Promise<UserGroupRecord | null> {
  const row = await executor.queryOne('SELECT * FROM user_groups WHERE code = $1', [code]);
  return row === undefined ? null : mapGroupRow(row);
}

export async function createUserGroup(
  executor: SqlExecutor,
  input: CreateUserGroupInput,
): Promise<UserGroupRecord> {
  const { dialect } = executor;
  const description = input.description ?? '';
  const isDefault = input.isDefault ?? false;
  const monthlyRelayQuotaBytes = input.monthlyRelayQuotaBytes ?? null;
  validateGroupInput({
    code: input.code,
    name: input.name,
    maxNetworks: input.maxNetworks,
    maxPeersPerNetwork: input.maxPeersPerNetwork,
    relayRateKbps: input.relayRateKbps,
    monthlyRelayQuotaBytes,
  });
  const id = `grp_${randomId16()}`;
  try {
    return await executor.inTransaction(async (tx) => {
      const existing = await tx.queryOne('SELECT id FROM user_groups WHERE code = $1', [input.code]);
      if (existing !== undefined) {
        throw new StoreError('duplicate-group-code', `user group code ${input.code} already exists`);
      }
      if (isDefault) {
        await tx.execute(`UPDATE user_groups SET is_default = ${dialect.boolFalse} WHERE is_default = ${dialect.boolTrue}`);
      }
      const inserted = await tx.queryOne(
        `INSERT INTO user_groups
           (id, code, name, description, is_default, max_networks, max_peers_per_network, relay_rate_kbps, monthly_relay_quota_bytes, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
         RETURNING *`,
        [
          id,
          input.code,
          input.name,
          description,
          dialect.encodeBool(isDefault),
          input.maxNetworks,
          input.maxPeersPerNetwork,
          input.relayRateKbps,
          monthlyRelayQuotaBytes,
          dialect.encodeTimestamp(new Date()),
        ],
      );
      if (isDefault) {
        await writeDefaultQuotasOn(tx, input);
      }
      if (inserted === undefined) {
        throw new StoreError('group-not-found', 'created user group disappeared');
      }
      return mapGroupRow(inserted);
    });
  } catch (error) {
    if (dialect.isUniqueViolation(error, 'code')) {
      throw new StoreError('duplicate-group-code', `user group code ${input.code} already exists`);
    }
    throw error;
  }
}

export async function updateUserGroup(
  executor: SqlExecutor,
  id: string,
  patch: UpdateUserGroupPatch,
): Promise<UserGroupRecord> {
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const existingRow = await tx.queryOne(`SELECT * FROM user_groups WHERE id = $1${dialect.forUpdate}`, [id]);
    if (existingRow === undefined) {
      throw new StoreError('group-not-found', `user group ${id} does not exist`);
    }
    const existing = mapGroupRow(existingRow);
    const merged = {
      name: patch.name ?? existing.name,
      description: 'description' in patch ? (patch.description ?? '') : existing.description,
      isDefault: patch.isDefault ?? existing.isDefault,
      maxNetworks: patch.maxNetworks ?? existing.maxNetworks,
      maxPeersPerNetwork: patch.maxPeersPerNetwork ?? existing.maxPeersPerNetwork,
      relayRateKbps: patch.relayRateKbps ?? existing.relayRateKbps,
      monthlyRelayQuotaBytes:
        'monthlyRelayQuotaBytes' in patch ? (patch.monthlyRelayQuotaBytes ?? null) : existing.monthlyRelayQuotaBytes,
    };
    validateGroupInput({
      code: existing.code,
      name: merged.name,
      maxNetworks: merged.maxNetworks,
      maxPeersPerNetwork: merged.maxPeersPerNetwork,
      relayRateKbps: merged.relayRateKbps,
      monthlyRelayQuotaBytes: merged.monthlyRelayQuotaBytes,
    });
    if (merged.isDefault && !existing.isDefault) {
      await tx.execute(
        `UPDATE user_groups SET is_default = ${dialect.boolFalse} WHERE id != $1 AND is_default = ${dialect.boolTrue}`,
        [id],
      );
    }
    const updated = await tx.queryOne(
      `UPDATE user_groups
       SET name = $2, description = $3, is_default = $4, max_networks = $5, max_peers_per_network = $6, relay_rate_kbps = $7, monthly_relay_quota_bytes = $8, updated_at = $9
       WHERE id = $1
       RETURNING *`,
      [
        id,
        merged.name,
        merged.description,
        dialect.encodeBool(merged.isDefault),
        merged.maxNetworks,
        merged.maxPeersPerNetwork,
        merged.relayRateKbps,
        merged.monthlyRelayQuotaBytes,
        dialect.encodeTimestamp(new Date()),
      ],
    );
    if (merged.isDefault) {
      await writeDefaultQuotasOn(tx, merged);
    }
    if (updated === undefined) {
      throw new StoreError('group-not-found', 'user group disappeared after update');
    }
    return mapGroupRow(updated);
  });
}

export async function deleteUserGroup(executor: SqlExecutor, id: string): Promise<void> {
  const { dialect } = executor;
  await executor.inTransaction(async (tx) => {
    const row = await tx.queryOne(`SELECT * FROM user_groups WHERE id = $1${dialect.forUpdate}`, [id]);
    if (row === undefined) {
      throw new StoreError('group-not-found', `user group ${id} does not exist`);
    }
    if (toBool(row.is_default)) {
      throw new StoreError('cannot-delete-default-group', 'the default user group cannot be deleted');
    }
    const counted = await tx.queryOne('SELECT COUNT(*) AS count FROM users WHERE group_id = $1', [id]);
    if (toNum(counted?.count) > 0) {
      throw new StoreError('group-in-use', `user group ${id} still has users assigned`);
    }
    await tx.execute('DELETE FROM user_groups WHERE id = $1', [id]);
  });
}

export async function resolveEffectiveGroupOn(
  q: SqlQueryExecutor,
  dialect: SqlDialect,
  assignedGroupId: string,
  groupExpiresAt: string | null,
  nowMs: number,
): Promise<{ group: UserGroupRecord; isExpiredFallback: boolean }> {
  const groupById = new Map<string, UserGroupRecord>();
  if (!isUserGroupExpired(groupExpiresAt, nowMs)) {
    const assignedRow = await q.queryOne('SELECT * FROM user_groups WHERE id = $1', [assignedGroupId]);
    if (assignedRow !== undefined) {
      const assigned = mapGroupRow(assignedRow);
      groupById.set(assigned.id, assigned);
    }
  }
  let fallbackDefaultGroup: UserGroupRecord | undefined;
  if (groupById.size === 0) {
    let fallbackRow = await q.queryOne(`SELECT * FROM user_groups WHERE is_default = ${dialect.boolTrue} LIMIT 1`);
    if (fallbackRow === undefined) {
      fallbackRow = await q.queryOne('SELECT * FROM user_groups WHERE id = $1', [DEFAULT_GROUP_ID]);
    }
    if (fallbackRow !== undefined) {
      fallbackDefaultGroup = mapGroupRow(fallbackRow);
      groupById.set(fallbackDefaultGroup.id, fallbackDefaultGroup);
    }
  }
  const { effectiveGroup, isExpiredFallback } = resolveEffectiveGroupFromMap(
    { groupId: assignedGroupId, groupExpiresAt },
    groupById,
    fallbackDefaultGroup,
    nowMs,
  );
  return {
    group: effectiveGroup ?? buildSyntheticDefaultGroup(await querySettingsOn(q)),
    isExpiredFallback,
  };
}

export async function resolveEffectiveUserQuota(
  executor: SqlExecutor,
  userId: string,
  nowMs?: number,
): Promise<EffectiveUserQuota> {
  const { dialect } = executor;
  const at = nowMs ?? Date.now();
  const row = await executor.queryOne('SELECT * FROM users WHERE id = $1', [userId]);
  if (row === undefined) {
    throw new StoreError('user-not-found', `user ${userId} does not exist`);
  }
  const user = mapUserRow(row);
  const { group, isExpiredFallback } = await resolveEffectiveGroupOn(
    executor,
    dialect,
    user.groupId,
    user.groupExpiresAt,
    at,
  );
  const yearMonth = currentUtcYearMonth(at);
  const usageRow = await executor.queryOne(
    `SELECT ${dialect.castBigIntAsText('relay_bytes')} AS relay_bytes FROM monthly_relay_usage WHERE user_id = $1 AND year_month = $2`,
    [userId, yearMonth],
  );
  return {
    group,
    assignedGroupId: user.groupId,
    groupExpiresAt: user.groupExpiresAt,
    isExpiredFallback,
    yearMonth,
    monthlyRelayUsedBytes: usageRow === undefined ? 0 : toNum(usageRow.relay_bytes),
  };
}

export async function resolveNetworkEffectiveQuota(
  executor: SqlExecutor,
  networkId: string,
  nowMs?: number,
): Promise<EffectiveUserQuota> {
  const row = await executor.queryOne('SELECT owner_id FROM networks WHERE id = $1', [networkId]);
  if (row === undefined) {
    throw new StoreError('network-not-found', `network ${networkId} does not exist`);
  }
  return resolveEffectiveUserQuota(executor, str(row.owner_id), nowMs);
}

export async function getMonthlyRelayUsage(
  executor: SqlExecutor,
  userId: string,
  yearMonth: string,
): Promise<number> {
  const { dialect } = executor;
  const row = await executor.queryOne(
    `SELECT ${dialect.castBigIntAsText('relay_bytes')} AS relay_bytes FROM monthly_relay_usage WHERE user_id = $1 AND year_month = $2`,
    [userId, yearMonth],
  );
  return row === undefined ? 0 : toNum(row.relay_bytes);
}

export async function listMonthlyRelayUsage(
  executor: SqlExecutor,
  yearMonth: string,
): Promise<Map<string, number>> {
  const { dialect } = executor;
  const { rows } = await executor.query(
    `SELECT user_id, ${dialect.castBigIntAsText('relay_bytes')} AS relay_bytes FROM monthly_relay_usage WHERE year_month = $1`,
    [yearMonth],
  );
  const usage = new Map<string, number>();
  for (const row of rows) {
    usage.set(str(row.user_id), toNum(row.relay_bytes));
  }
  return usage;
}
