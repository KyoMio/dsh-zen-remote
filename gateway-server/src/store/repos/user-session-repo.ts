import { randomBytes } from 'node:crypto';

import { generatePassword, hashPassword } from '../../master-key.js';
import { ARCHIVE_RELAY_BATCHES, ARCHIVE_RELAY_LEASES, UNLINK_RELAY_DIRECTIONS } from '../relay-ledger.js';
import {
  mapUserRow,
  optIso,
  optText,
  randomId24,
  sha256Hex,
  str,
  toBool,
  toNum,
  toTimestampMs,
} from '../row-mappers.js';
import type { Row } from '../row-mappers.js';
import type { SqlDialect, SqlExecutor, SqlQueryExecutor } from '../sql-dialect.js';
import { DEFAULT_GROUP_ID, StoreError } from '../types.js';
import type {
  AdminUserPatch,
  BootstrapAdminInput,
  BootstrapAdminResult,
  CreateUserInput,
  SessionIssued,
  UserRecord,
  UserRole,
} from '../types.js';

async function assertNotLastActiveAdminOn(
  q: SqlQueryExecutor,
  dialect: SqlDialect,
  row: Row,
  nextActive: boolean,
  nextRole?: UserRole,
): Promise<void> {
  const isCurrentlyActiveAdmin = str(row.role) === 'admin' && toBool(row.active);
  const losesAdminStanding = (nextRole !== undefined && nextRole !== 'admin') || !nextActive;
  if (!isCurrentlyActiveAdmin || !losesAdminStanding) return;
  const counted = await q.queryOne(
    `SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = ${dialect.boolTrue}`,
  );
  if (toNum(counted?.count) <= 1) {
    throw new StoreError('last-admin', 'cannot demote or disable the only active admin');
  }
}

export async function ensureBootstrapAdmin(
  executor: SqlExecutor,
  input: BootstrapAdminInput,
): Promise<BootstrapAdminResult> {
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const existing = await tx.queryOne(`SELECT id FROM users WHERE role = 'admin' LIMIT 1${dialect.forUpdate}`);
    if (existing !== undefined) {
      return { created: false, email: input.email };
    }
    const generatedPassword = input.password === undefined ? generatePassword() : undefined;
    const passwordHash = await hashPassword(input.password ?? (generatedPassword as string));
    const id = randomId24();
    await tx.execute(
      `INSERT INTO users (id, email, password_hash, role, active, created_at) VALUES ($1, $2, $3, $4, ${dialect.boolTrue}, $5)`,
      [id, input.email, passwordHash, 'admin', dialect.encodeTimestamp(new Date())],
    );
    if (generatedPassword === undefined) {
      return { created: true, email: input.email };
    }
    return { created: true, email: input.email, generatedPassword };
  });
}

export async function createUser(executor: SqlExecutor, input: CreateUserInput): Promise<UserRecord> {
  const { dialect } = executor;
  try {
    return await executor.inTransaction(async (tx) => {
      if (input.groupId !== undefined && input.groupId !== null) {
        const group = await tx.queryOne('SELECT id FROM user_groups WHERE id = $1', [input.groupId]);
        if (group === undefined) {
          throw new StoreError('group-not-found', `user group ${input.groupId} does not exist`);
        }
      }
      const id = randomId24();
      const inserted = await tx.queryOne(
        `INSERT INTO users (id, email, password_hash, role, active, group_id, group_expires_at, email_verified_at, created_at)
         VALUES ($1, $2, $3, $4, ${dialect.boolTrue}, COALESCE($5, (SELECT id FROM user_groups WHERE is_default = ${dialect.boolTrue} LIMIT 1), '${DEFAULT_GROUP_ID}'), $6, $7, $8)
         RETURNING *`,
        [
          id,
          input.email,
          input.passwordHash,
          input.role,
          input.groupId ?? null,
          input.groupExpiresAt ?? null,
          input.emailVerifiedAt ?? null,
          dialect.encodeTimestamp(new Date()),
        ],
      );
      if (inserted === undefined) {
        throw new StoreError('user-not-found', 'created user disappeared');
      }
      return mapUserRow(inserted);
    });
  } catch (error) {
    if (dialect.isUniqueViolation(error, 'email')) {
      throw new StoreError('duplicate-email', `user with email ${input.email} already exists`);
    }
    throw error;
  }
}

export async function findUserByEmail(executor: SqlExecutor, email: string): Promise<UserRecord | null> {
  const row = await executor.queryOne('SELECT * FROM users WHERE email = $1', [email]);
  return row === undefined ? null : mapUserRow(row);
}

export async function findUserById(executor: SqlExecutor, id: string): Promise<UserRecord | null> {
  const row = await executor.queryOne('SELECT * FROM users WHERE id = $1', [id]);
  return row === undefined ? null : mapUserRow(row);
}

export async function listUsers(executor: SqlExecutor): Promise<UserRecord[]> {
  const { rows } = await executor.query('SELECT * FROM users ORDER BY created_at, id');
  return rows.map(mapUserRow);
}

export async function setUserActive(executor: SqlExecutor, userId: string, active: boolean): Promise<void> {
  const { dialect } = executor;
  await executor.inTransaction(async (tx) => {
    const found = await tx.queryOne(`SELECT role, active FROM users WHERE id = $1${dialect.forUpdate}`, [userId]);
    if (found === undefined) {
      throw new StoreError('user-not-found', `user ${userId} does not exist`);
    }
    await assertNotLastActiveAdminOn(tx, dialect, found, active);
    const updated = await tx.queryOne('UPDATE users SET active = $2 WHERE id = $1 RETURNING id', [
      userId,
      dialect.encodeBool(active),
    ]);
    if (updated === undefined) {
      throw new StoreError('user-not-found', `user ${userId} does not exist`);
    }
    if (!active) {
      await tx.execute('DELETE FROM sessions WHERE user_id = $1', [userId]);
    }
  });
}

export async function updateUserByAdmin(
  executor: SqlExecutor,
  userId: string,
  patch: AdminUserPatch,
): Promise<UserRecord> {
  const { dialect } = executor;
  return executor.inTransaction(async (tx) => {
    const row = await tx.queryOne(`SELECT * FROM users WHERE id = $1${dialect.forUpdate}`, [userId]);
    if (row === undefined) {
      throw new StoreError('user-not-found', `user ${userId} does not exist`);
    }
    const nextActive = patch.active ?? toBool(row.active);
    const nextRole: UserRole = patch.role ?? (str(row.role) === 'admin' ? 'admin' : 'user');
    await assertNotLastActiveAdminOn(tx, dialect, row, nextActive, nextRole);
    if (typeof patch.groupId === 'string') {
      const group = await tx.queryOne('SELECT id FROM user_groups WHERE id = $1', [patch.groupId]);
      if (group === undefined) {
        throw new StoreError('group-not-found', `user group ${patch.groupId} does not exist`);
      }
    }
    let nextGroupId: string;
    if (typeof patch.groupId === 'string') {
      nextGroupId = patch.groupId;
    } else if (patch.groupId === null) {
      const active = await tx.queryOne(`SELECT id FROM user_groups WHERE is_default = ${dialect.boolTrue} LIMIT 1`);
      nextGroupId = active !== undefined ? str(active.id) : DEFAULT_GROUP_ID;
    } else {
      nextGroupId = optText(row.group_id) ?? DEFAULT_GROUP_ID;
    }
    const nextGroupExpiresAt = patch.groupExpiresAt !== undefined ? patch.groupExpiresAt : optIso(row.group_expires_at);
    const nextEmailVerifiedAt =
      patch.emailVerifiedAt !== undefined ? patch.emailVerifiedAt : optIso(row.email_verified_at);
    const updated = await tx.queryOne(
      'UPDATE users SET role = $2, active = $3, group_id = $4, group_expires_at = $5, email_verified_at = $6 WHERE id = $1 RETURNING *',
      [userId, nextRole, dialect.encodeBool(nextActive), nextGroupId, nextGroupExpiresAt, nextEmailVerifiedAt],
    );
    if (!nextActive) {
      await tx.execute('DELETE FROM sessions WHERE user_id = $1', [userId]);
    }
    if (updated === undefined) {
      throw new StoreError('user-not-found', 'user disappeared after admin update');
    }
    return mapUserRow(updated);
  });
}

export async function deleteUser(executor: SqlExecutor, userId: string): Promise<void> {
  const { dialect } = executor;
  await executor.inTransaction(async (tx) => {
    const found = await tx.queryOne(`SELECT role, active FROM users WHERE id = $1${dialect.forUpdate}`, [userId]);
    if (found === undefined) {
      throw new StoreError('user-not-found', `user ${userId} does not exist`);
    }
    await assertNotLastActiveAdminOn(tx, dialect, found, false);
    await tx.execute(ARCHIVE_RELAY_LEASES, [userId]);
    await tx.execute(ARCHIVE_RELAY_BATCHES, [userId]);
    await tx.execute(UNLINK_RELAY_DIRECTIONS, [userId]);
    await tx.execute('DELETE FROM users WHERE id = $1', [userId]);
  });
}

export async function updateUserPassword(
  executor: SqlExecutor,
  userId: string,
  passwordHash: string,
  keepTokenHash?: string,
): Promise<void> {
  const { dialect } = executor;
  await executor.inTransaction(async (tx) => {
    const found = await tx.queryOne(`SELECT id FROM users WHERE id = $1${dialect.forUpdate}`, [userId]);
    if (found === undefined) {
      throw new StoreError('user-not-found', `user ${userId} does not exist`);
    }
    await tx.execute('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, passwordHash]);
    if (keepTokenHash === undefined) {
      await tx.execute('DELETE FROM sessions WHERE user_id = $1', [userId]);
    } else {
      await tx.execute('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, keepTokenHash]);
    }
  });
}

export async function updateUserEmail(
  executor: SqlExecutor,
  userId: string,
  email: string,
  emailVerifiedAt: string | null,
): Promise<UserRecord> {
  const { dialect } = executor;
  try {
    return await executor.inTransaction(async (tx) => {
      const found = await tx.queryOne(`SELECT id FROM users WHERE id = $1${dialect.forUpdate}`, [userId]);
      if (found === undefined) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      const existing = await tx.queryOne('SELECT id FROM users WHERE email = $1', [email]);
      if (existing !== undefined && str(existing.id) !== userId) {
        throw new StoreError('duplicate-email', `user with email ${email} already exists`);
      }
      const updated = await tx.queryOne(
        'UPDATE users SET email = $2, email_verified_at = $3 WHERE id = $1 RETURNING *',
        [userId, email, emailVerifiedAt],
      );
      if (updated === undefined) {
        throw new StoreError('user-not-found', 'user disappeared after email update');
      }
      return mapUserRow(updated);
    });
  } catch (error) {
    if (dialect.isUniqueViolation(error, 'email')) {
      throw new StoreError('duplicate-email', `user with email ${email} already exists`);
    }
    throw error;
  }
}

export async function deleteAllUserSessions(
  executor: SqlExecutor,
  userId: string,
  exceptTokenHash?: string,
): Promise<number> {
  return executor.inTransaction(async (tx) => {
    const found = await tx.queryOne('SELECT id FROM users WHERE id = $1', [userId]);
    if (found === undefined) {
      throw new StoreError('user-not-found', `user ${userId} does not exist`);
    }
    const deleted =
      exceptTokenHash === undefined
        ? await tx.query('DELETE FROM sessions WHERE user_id = $1 RETURNING token_hash', [userId])
        : await tx.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2 RETURNING token_hash', [
            userId,
            exceptTokenHash,
          ]);
    return deleted.rows.length;
  });
}

export async function createSession(
  executor: SqlExecutor,
  userId: string,
  ttlMs: number,
): Promise<SessionIssued> {
  const { dialect } = executor;
  const token = randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(token);
  const expiresAtDate = new Date(Date.now() + ttlMs);
  await executor.execute(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES ($1, $2, $3, $4)',
    [tokenHash, userId, dialect.encodeTimestamp(expiresAtDate), dialect.encodeTimestamp(new Date())],
  );
  return { token, tokenHash, expiresAt: expiresAtDate.toISOString() };
}

export async function getSessionUser(
  executor: SqlExecutor,
  tokenHash: string,
  now: number,
): Promise<UserRecord | null> {
  const row = await executor.queryOne(
    'SELECT s.expires_at AS expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1',
    [tokenHash],
  );
  if (row === undefined) return null;
  if (!(toTimestampMs(row.expires_at) > now)) return null;
  if (!toBool(row.active)) return null;
  return mapUserRow(row);
}

export async function deleteSession(executor: SqlExecutor, tokenHash: string): Promise<void> {
  await executor.execute('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
}

export async function pruneExpiredSessions(executor: SqlExecutor, now: number): Promise<number> {
  const { dialect } = executor;
  const { rows } = await executor.query('DELETE FROM sessions WHERE expires_at <= $1 RETURNING token_hash', [
    dialect.encodeTimestamp(new Date(now)),
  ]);
  return rows.length;
}
