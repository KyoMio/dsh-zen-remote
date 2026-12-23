import {
  BASE_SETTINGS_KEYS,
  DEFAULT_EXTENDED_SETTINGS,
  DEFAULT_GROUP_CODE,
  DEFAULT_GROUP_ID,
  DEFAULT_GROUP_NAME,
  QUOTA_SETTINGS_KEYS,
  SETTINGS_KEYS,
  encodeSettingsValue,
  parseExtendedSettingsRows,
  parseSettingsRows,
} from '../types.js';
import type {
  ExtendedSettingsPatch,
  ExtendedSystemSettings,
  SettingsPatch,
  SystemSettings,
} from '../types.js';
import { str } from '../row-mappers.js';
import type { SqlDialect, SqlExecutor, SqlQueryExecutor } from '../sql-dialect.js';

const UPSERT_SETTING_SQL =
  'INSERT INTO system_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value';

export async function querySettingsOn(q: SqlQueryExecutor): Promise<SystemSettings> {
  const { rows } = await q.query('SELECT key, value FROM system_settings');
  return parseSettingsRows(rows);
}

export async function getSettings(executor: SqlExecutor): Promise<SystemSettings> {
  return querySettingsOn(executor);
}

export async function getExtendedSettings(executor: SqlExecutor): Promise<ExtendedSystemSettings> {
  const { rows } = await executor.query('SELECT key, value FROM system_settings');
  return parseExtendedSettingsRows(rows);
}

export async function writeDefaultQuotasOn(
  q: SqlQueryExecutor,
  group: { maxNetworks: number; maxPeersPerNetwork: number; relayRateKbps: number },
): Promise<void> {
  await q.execute(UPSERT_SETTING_SQL, [SETTINGS_KEYS.maxNetworksPerUser, encodeSettingsValue(group.maxNetworks)]);
  await q.execute(UPSERT_SETTING_SQL, [SETTINGS_KEYS.defaultMaxPeers, encodeSettingsValue(group.maxPeersPerNetwork)]);
  await q.execute(UPSERT_SETTING_SQL, [SETTINGS_KEYS.relayRateKbps, encodeSettingsValue(group.relayRateKbps)]);
}

async function applySettingsPatch(
  executor: SqlExecutor,
  patch: ExtendedSettingsPatch,
  keys: ReadonlyArray<keyof ExtendedSystemSettings>,
): Promise<void> {
  const { dialect } = executor;
  await executor.inTransaction(async (tx) => {
    const current = await querySettingsOn(tx);
    const quotaTouched = QUOTA_SETTINGS_KEYS.some((key) => patch[key] !== undefined);
    for (const key of keys) {
      const value = patch[key];
      if (value !== undefined) {
        await tx.execute(UPSERT_SETTING_SQL, [SETTINGS_KEYS[key], encodeSettingsValue(value)]);
      }
    }
    if (quotaTouched) {
      await tx.execute(
        `UPDATE user_groups SET max_networks = $1, max_peers_per_network = $2, relay_rate_kbps = $3, updated_at = $4 WHERE is_default = ${dialect.boolTrue}`,
        [
          patch.maxNetworksPerUser ?? current.maxNetworksPerUser,
          patch.defaultMaxPeers ?? current.defaultMaxPeers,
          patch.relayRateKbps ?? current.relayRateKbps,
          dialect.encodeTimestamp(new Date()),
        ],
      );
    }
  });
}

export async function updateSettings(executor: SqlExecutor, patch: SettingsPatch): Promise<SystemSettings> {
  await applySettingsPatch(executor, patch, Object.keys(BASE_SETTINGS_KEYS) as Array<keyof SystemSettings>);
  return getSettings(executor);
}

export async function updateExtendedSettings(
  executor: SqlExecutor,
  patch: ExtendedSettingsPatch,
): Promise<ExtendedSystemSettings> {
  await applySettingsPatch(executor, patch, Object.keys(SETTINGS_KEYS) as Array<keyof ExtendedSystemSettings>);
  return getExtendedSettings(executor);
}

async function syncQuotaColumnsOn(
  q: SqlQueryExecutor,
  dialect: SqlDialect,
  groupId: string,
  keys: ReadonlySet<keyof SystemSettings>,
): Promise<void> {
  const settings = await querySettingsOn(q);
  const now = dialect.encodeTimestamp(new Date());
  if (keys.has('maxNetworksPerUser')) {
    await q.execute('UPDATE user_groups SET max_networks = $2, updated_at = $3 WHERE id = $1', [
      groupId,
      settings.maxNetworksPerUser,
      now,
    ]);
  }
  if (keys.has('defaultMaxPeers')) {
    await q.execute('UPDATE user_groups SET max_peers_per_network = $2, updated_at = $3 WHERE id = $1', [
      groupId,
      settings.defaultMaxPeers,
      now,
    ]);
  }
  if (keys.has('relayRateKbps')) {
    await q.execute('UPDATE user_groups SET relay_rate_kbps = $2, updated_at = $3 WHERE id = $1', [
      groupId,
      settings.relayRateKbps,
      now,
    ]);
  }
}

export async function ensureDefaultGroupOn(
  q: SqlQueryExecutor,
  dialect: SqlDialect,
  filledQuotaKeys: ReadonlySet<keyof SystemSettings>,
): Promise<void> {
  let active = await q.queryOne(`SELECT id FROM user_groups WHERE is_default = ${dialect.boolTrue} LIMIT 1`);
  if (active === undefined) {
    const settings = await querySettingsOn(q);
    const now = dialect.encodeTimestamp(new Date());
    await q.execute(
      `INSERT INTO user_groups
         (id, code, name, description, is_default, max_networks, max_peers_per_network, relay_rate_kbps, monthly_relay_quota_bytes, created_at, updated_at)
       VALUES ($1, $2, $3, '', ${dialect.boolTrue}, $4, $5, $6, NULL, $7, $7)
       ON CONFLICT DO NOTHING`,
      [
        DEFAULT_GROUP_ID,
        DEFAULT_GROUP_CODE,
        DEFAULT_GROUP_NAME,
        settings.maxNetworksPerUser,
        settings.defaultMaxPeers,
        settings.relayRateKbps,
        now,
      ],
    );
    await q.execute(
      `UPDATE user_groups SET is_default = ${dialect.boolTrue}, updated_at = $2 WHERE id = $1 AND is_default = ${dialect.boolFalse}`,
      [DEFAULT_GROUP_ID, now],
    );
    active = await q.queryOne(`SELECT id FROM user_groups WHERE is_default = ${dialect.boolTrue} LIMIT 1`);
  }
  if (active !== undefined && filledQuotaKeys.size > 0) {
    await syncQuotaColumnsOn(q, dialect, str(active.id), filledQuotaKeys);
  }
}

export async function seedSettings(executor: SqlExecutor, seed: Partial<ExtendedSystemSettings>): Promise<void> {
  const { dialect } = executor;
  await executor.inTransaction(async (tx) => {
    const insert = 'INSERT INTO system_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key';
    const filledQuotaKeys = new Set<keyof SystemSettings>();
    for (const key of Object.keys(SETTINGS_KEYS) as Array<keyof ExtendedSystemSettings>) {
      const value = seed[key] ?? DEFAULT_EXTENDED_SETTINGS[key];
      const result = await tx.query(insert, [SETTINGS_KEYS[key], encodeSettingsValue(value)]);
      if (result.rows.length > 0 && (QUOTA_SETTINGS_KEYS as ReadonlyArray<string>).includes(key)) {
        filledQuotaKeys.add(key as keyof SystemSettings);
      }
    }
    await ensureDefaultGroupOn(tx, dialect, filledQuotaKeys);
  });
}
