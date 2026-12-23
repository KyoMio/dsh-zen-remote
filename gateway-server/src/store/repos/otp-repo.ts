import { StoreError, decideOtpVerify } from '../types.js';
import type {
  EmailOtpIssued,
  EmailOtpPurpose,
  IssueEmailOtpInput,
  VerifyEmailOtpInput,
} from '../types.js';
import { randomId24, str, toNum, toTimestampMs } from '../row-mappers.js';
import type { Row } from '../row-mappers.js';
import type { SqlDialect, SqlExecutor, SqlQueryExecutor } from '../sql-dialect.js';

async function getActiveOtpRowOn(
  q: SqlQueryExecutor,
  dialect: SqlDialect,
  email: string,
  purpose: string,
  nowDate: Date,
): Promise<Row | undefined> {
  return q.queryOne(
    'SELECT * FROM email_otps WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > $3 ORDER BY created_at DESC, id DESC LIMIT 1',
    [email, purpose, dialect.encodeTimestamp(nowDate)],
  );
}

export async function issueEmailOtp(
  executor: SqlExecutor,
  input: IssueEmailOtpInput,
): Promise<EmailOtpIssued> {
  const { dialect } = executor;
  const email = input.email.trim().toLowerCase();
  const nowMs = input.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const expiresAtDate = new Date(nowMs + input.ttlMs);
  const cooldownUntilDate = new Date(nowMs + input.cooldownMs);
  return executor.inTransaction(async (tx) => {
    const active = await getActiveOtpRowOn(tx, dialect, email, input.purpose, nowDate);
    if (active !== undefined) {
      const activeCooldownMs = toTimestampMs(active.cooldown_until);
      if (Number.isFinite(activeCooldownMs) && activeCooldownMs > nowMs) {
        throw new StoreError('otp-cooldown', `an otp for ${email} (${input.purpose}) was issued recently`);
      }
    }
    await tx.execute('UPDATE email_otps SET consumed_at = $1 WHERE email = $2 AND purpose = $3 AND consumed_at IS NULL', [
      dialect.encodeTimestamp(nowDate),
      email,
      input.purpose,
    ]);
    const id = randomId24();
    await tx.execute(
      'INSERT INTO email_otps (id, email, purpose, code_hash, attempts, expires_at, cooldown_until, consumed_at, created_at) VALUES ($1, $2, $3, $4, 0, $5, $6, NULL, $7)',
      [
        id,
        email,
        input.purpose,
        input.codeHash,
        dialect.encodeTimestamp(expiresAtDate),
        dialect.encodeTimestamp(cooldownUntilDate),
        dialect.encodeTimestamp(nowDate),
      ],
    );
    return {
      id,
      email,
      purpose: input.purpose,
      expiresAt: expiresAtDate.toISOString(),
      cooldownUntil: cooldownUntilDate.toISOString(),
    };
  });
}

export async function clearEmailOtp(
  executor: SqlExecutor,
  email: string,
  purpose: EmailOtpPurpose,
): Promise<void> {
  await executor.execute('DELETE FROM email_otps WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL', [
    email.trim().toLowerCase(),
    purpose,
  ]);
}

/**
 * Verifies and consumes an active OTP.
 * Failed attempt increments are committed inside the transaction BEFORE throwing
 * StoreError('otp-invalid' | 'otp-locked') so lockouts are never rolled back.
 */
export async function verifyAndConsumeEmailOtp(
  executor: SqlExecutor,
  input: VerifyEmailOtpInput,
): Promise<void> {
  const { dialect } = executor;
  const email = input.email.trim().toLowerCase();
  const nowMs = input.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const outcome = await executor.inTransaction(async (tx) => {
    const row = await getActiveOtpRowOn(tx, dialect, email, input.purpose, nowDate);
    if (row === undefined) {
      return 'invalid' as const;
    }
    const decision = decideOtpVerify(
      { codeHash: str(row.code_hash), attempts: toNum(row.attempts) },
      input.codeHash,
      input.maxAttempts,
    );
    if (decision.action === 'consume') {
      await tx.execute('UPDATE email_otps SET consumed_at = $1 WHERE id = $2', [
        dialect.encodeTimestamp(nowDate),
        str(row.id),
      ]);
    } else if (decision.action === 'count-attempt') {
      await tx.execute('UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1', [str(row.id)]);
    }
    return decision.outcome;
  });
  if (outcome === 'locked') {
    throw new StoreError('otp-locked', `otp for ${email} (${input.purpose}) is locked after too many failed attempts`);
  }
  if (outcome === 'invalid') {
    throw new StoreError('otp-invalid', `otp for ${email} (${input.purpose}) is invalid or expired`);
  }
}

export async function pruneExpiredOtps(executor: SqlExecutor, nowMs: number): Promise<number> {
  const { dialect } = executor;
  const { rows } = await executor.query('DELETE FROM email_otps WHERE expires_at <= $1 RETURNING id', [
    dialect.encodeTimestamp(new Date(nowMs)),
  ]);
  return rows.length;
}
