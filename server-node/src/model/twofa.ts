import type { Prisma } from '../../generated/sqlite';

import type { DatabaseEngine } from '../db/dsn';
import { validatePasswordAndHash } from '../common/crypto';
import {
  LOCKOUT_DURATION_SECONDS,
  MAX_FAIL_ATTEMPTS,
  VerificationCodeError,
  hashBackupCode,
  normalizeBackupCode,
  validateBackupCode as validateBackupCodeFormat,
  validateNumericCode,
  validateTOTPCode,
} from '../common/totp';
import type { AuthSessionIdentity } from './auth-flow';
import { UserNotFoundError, incrementUserAuthVersionWithTx } from './user';
import { publishUserCache } from './auth-cache-port';
import { validateAuthSessionWithTx } from './user-session';
import { lockForUpdate } from './sql-lock';

/** `model/errors.go:29` `ErrTwoFANotEnabled` — the factor is absent or disabled. */
export class TwoFANotEnabledError extends Error {
  constructor() {
    super('two-factor authentication is not enabled');
    this.name = 'TwoFANotEnabledError';
  }
}

/** `model/twofa_enrollment.go:12` `ErrTwoFASetupInvalid`. */
export class TwoFASetupInvalidError extends Error {
  constructor() {
    super('The two-factor setup has expired or changed. Start setup again.');
    this.name = 'TwoFASetupInvalidError';
  }
}

/** `model/twofa_enrollment.go:13` `ErrTwoFACodeInvalid`. */
export class TwoFACodeInvalidError extends Error {
  constructor() {
    super('The authenticator code is incorrect.');
    this.name = 'TwoFACodeInvalidError';
  }
}

export class TwoFAUpdateConflictError extends Error {
  constructor() {
    super('conflicting updates to the 2FA failure count, please retry');
    this.name = 'TwoFAUpdateConflictError';
  }
}

/** A Prisma root client that can open the interactive transaction these writes need. */
export type TwoFARunner = Prisma.TransactionClient & {
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
};

export interface TwoFARecord {
  id: number;
  userId: number;
  secret: string;
  isEnabled: boolean;
  failedAttempts: number;
  lockedUntil: Date | null;
  lastUsedAt: Date | null;
}

export async function getTwoFAByUserId(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<TwoFARecord | null> {
  if (userId === 0) throw new Error('user ID is empty');
  const row = await executor.twoFA.findFirst({
    where: { user_id: userId, deleted_at: null },
  });
  return row ? mapTwoFA(row) : null;
}

export function isTwoFALocked(twoFA: TwoFARecord, at = Date.now()): boolean {
  return twoFA.lockedUntil !== null && twoFA.lockedUntil.getTime() > at;
}

export async function incrementTwoFAFailedAttempts(
  executor: Prisma.TransactionClient,
  twoFA: TwoFARecord,
  at = Date.now(),
): Promise<void> {
  if (twoFA.id === 0) throw new Error('2FA record ID is empty');
  const now = new Date(at);
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await executor.twoFA.findFirst({
      where: { id: twoFA.id, deleted_at: null },
      select: { id: true, failed_attempts: true, locked_until: true },
    });
    if (!current) throw new TwoFANotEnabledError();
    if (current.locked_until !== null && current.locked_until.getTime() > at) {
      twoFA.failedAttempts = current.failed_attempts;
      twoFA.lockedUntil = current.locked_until;
      return;
    }

    const expiredLock = current.locked_until !== null;
    const nextFailedAttempts = expiredLock ? 1 : current.failed_attempts + 1;
    const nextLockedUntil = nextFailedAttempts >= MAX_FAIL_ATTEMPTS
      ? new Date(at + LOCKOUT_DURATION_SECONDS * 1000)
      : null;
    const updated = await executor.twoFA.updateMany({
      where: {
        id: current.id,
        deleted_at: null,
        failed_attempts: current.failed_attempts,
        OR: [
          { locked_until: null },
          { locked_until: { lte: now } },
        ],
      },
      data: {
        failed_attempts: nextFailedAttempts,
        locked_until: nextLockedUntil,
      },
    });
    if (updated.count === 0) continue;
    twoFA.failedAttempts = nextFailedAttempts;
    twoFA.lockedUntil = nextLockedUntil;
    return;
  }
  throw new TwoFAUpdateConflictError();
}

async function updateUsageState(
  executor: Prisma.TransactionClient,
  twoFA: TwoFARecord,
  lastUsedAt: Date,
): Promise<void> {
  if (twoFA.id === 0) throw new Error('2FA record ID is empty');
  await executor.twoFA.updateMany({
    where: { id: twoFA.id, deleted_at: null },
    data: {
      failed_attempts: 0,
      locked_until: null,
      last_used_at: lastUsedAt,
    },
  });
  twoFA.failedAttempts = 0;
  twoFA.lockedUntil = null;
  twoFA.lastUsedAt = lastUsedAt;
}

export async function validateTOTPAndUpdateUsage(
  executor: Prisma.TransactionClient,
  twoFA: TwoFARecord,
  code: string,
  at = Date.now(),
): Promise<boolean> {
  if (isTwoFALocked(twoFA, at)) return false;
  if (!validateTOTPCode(twoFA.secret, code, at)) {
    await incrementTwoFAFailedAttempts(executor, twoFA, at);
    return false;
  }
  await updateUsageState(executor, twoFA, new Date(at));
  return true;
}

export async function validateBackupCode(
  executor: Prisma.TransactionClient,
  userId: number,
  code: string,
): Promise<boolean> {
  if (!validateBackupCodeFormat(code)) return false;
  const normalized = normalizeBackupCode(code);
  const candidates = await executor.twoFABackupCode.findMany({
    where: { user_id: userId, is_used: false, deleted_at: null },
  });
  for (const candidate of candidates) {
    if (!(await validatePasswordAndHash(normalized, candidate.code_hash))) continue;
    const used = await executor.twoFABackupCode.updateMany({
      where: { id: candidate.id, is_used: false, deleted_at: null },
      data: { is_used: true, used_at: new Date() },
    });
    if (used.count === 1) return true;
  }
  return false;
}

export async function validateBackupCodeAndUpdateUsage(
  executor: Prisma.TransactionClient,
  twoFA: TwoFARecord,
  code: string,
  at = Date.now(),
): Promise<boolean> {
  if (isTwoFALocked(twoFA, at)) return false;
  if (!(await validateBackupCode(executor, twoFA.userId, code))) {
    await incrementTwoFAFailedAttempts(executor, twoFA, at);
    return false;
  }
  await updateUsageState(executor, twoFA, new Date(at));
  return true;
}

export async function verifyTwoFactorCode(
  executor: Prisma.TransactionClient,
  twoFA: TwoFARecord | null,
  code: string,
  at = Date.now(),
): Promise<boolean> {
  if (twoFA === null || !twoFA.isEnabled) throw new TwoFANotEnabledError();
  if (isTwoFALocked(twoFA, at)) return false;
  const trimmed = code.trim();
  try {
    const numeric = validateNumericCode(trimmed);
    return await validateTOTPAndUpdateUsage(executor, twoFA, numeric, at);
  } catch (error) {
    if (!(error instanceof VerificationCodeError)) throw error;
  }
  if (validateBackupCodeFormat(trimmed)) {
    return await validateBackupCodeAndUpdateUsage(executor, twoFA, trimmed, at);
  }
  await incrementTwoFAFailedAttempts(executor, twoFA, at);
  return false;
}

function mapTwoFA(row: {
  id: number;
  user_id: number;
  secret: string;
  is_enabled: boolean;
  failed_attempts: number;
  locked_until: Date | null;
  last_used_at: Date | null;
}): TwoFARecord {
  return {
    id: row.id,
    userId: row.user_id,
    secret: row.secret,
    isEnabled: row.is_enabled,
    failedAttempts: row.failed_attempts,
    lockedUntil: row.locked_until,
    lastUsedAt: row.last_used_at,
  };
}

/**
 * `model/twofa.go:144` `replaceBackupCodesWithTx`. GORM's plain `Delete` is a
 * soft delete on this model, so the retired hashes are stamped rather than
 * dropped — `validateBackupCode` only reads live rows, which is what makes a
 * replaced code stop working.
 */
export async function replaceBackupCodesWithTx(
  tx: Prisma.TransactionClient,
  userId: number,
  codes: readonly string[],
): Promise<void> {
  const now = new Date();
  await tx.twoFABackupCode.updateMany({
    where: { user_id: userId, deleted_at: null },
    data: { deleted_at: now },
  });
  for (const code of codes) {
    await tx.twoFABackupCode.create({
      data: {
        user_id: userId,
        code_hash: await hashBackupCode(code),
        is_used: false,
        created_at: now,
      },
    });
  }
}

/** `model/twofa.go:231` `GetUnusedBackupCodeCount`. */
export async function getUnusedBackupCodeCount(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<number> {
  return executor.twoFABackupCode.count({ where: { user_id: userId, is_used: false, deleted_at: null } });
}

/**
 * `model/twofa.go:166` `ReplaceBackupCodesForSession`: recovery credentials and
 * the user's authentication version move together in one transaction, so a
 * session that authorised the change is the only thing that can still be valid.
 */
export async function replaceBackupCodesForSession(
  runner: TwoFARunner,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
  codes: readonly string[],
): Promise<void> {
  await runner.$transaction(async (tx) => {
    await validateAuthSessionWithTx(tx, engine, identity);
    await lockEnabledTwoFA(tx, engine, identity.userId);
    await incrementUserAuthVersionWithTx(tx, engine, identity.userId);
    await replaceBackupCodesWithTx(tx, identity.userId, codes);
  });
  await publishUserCache(runner, identity.userId);
}

/**
 * `model/twofa.go:243` `DisableTwoFAForSession`. The auth version is advanced
 * inside the transaction, which is what invalidates every access token issued
 * against the old security configuration.
 */
export async function disableTwoFAForSession(
  runner: TwoFARunner,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
): Promise<void> {
  await runner.$transaction(async (tx) => {
    await validateAuthSessionWithTx(tx, engine, identity);
    await removeTwoFA(tx, engine, identity.userId);
  });
  await publishUserCache(runner, identity.userId);
}

/**
 * `model/twofa.go:239` `DisableTwoFAWithAuthVersion`, the administrative path
 * with no authorising session: the user row is locked instead, so the version
 * bump cannot race a concurrent change of the same account.
 */
export async function disableTwoFA(
  runner: TwoFARunner,
  engine: DatabaseEngine,
  userId: number,
): Promise<void> {
  await runner.$transaction(async (tx) => {
    if ((await lockForUpdate(tx, engine, 'users', 'id = ? AND deleted_at IS NULL', [userId])) === 0) {
      throw new UserNotFoundError();
    }
    await removeTwoFA(tx, engine, userId);
  });
  await publishUserCache(runner, userId);
}

/** `model/twofa.go:340` `GetTwoFAStats`, the administrator's coverage view. */
export async function twoFAStats(
  executor: Prisma.TransactionClient,
): Promise<{ total_users: number; enabled_users: number; enabled_rate: string }> {
  const totalUsers = await executor.user.count({ where: { deleted_at: null } });
  const enabledUsers = await executor.twoFA.count({ where: { is_enabled: true, deleted_at: null } });
  const enabledRate = totalUsers > 0 ? (enabledUsers / totalUsers) * 100 : 0;
  return {
    total_users: totalUsers,
    enabled_users: enabledUsers,
    enabled_rate: `${enabledRate.toFixed(1)}%`,
  };
}

/**
 * `model/twofa.go:256-269`: the enabled factor row, locked, then removed with
 * its recovery codes. Both deletes are `Unscoped()` in Go — a disabled factor
 * must leave no hash a former backup code could still be checked against.
 */
async function removeTwoFA(
  tx: Prisma.TransactionClient,
  engine: DatabaseEngine,
  userId: number,
): Promise<void> {
  const enabled = await lockEnabledTwoFA(tx, engine, userId);
  await incrementUserAuthVersionWithTx(tx, engine, userId);
  await tx.twoFABackupCode.deleteMany({ where: { user_id: userId } });
  await tx.twoFA.deleteMany({ where: { id: enabled.id } });
}

/**
 * `model/twofa.go:180` and `:257`: lock the account's factor rows and refuse an
 * account with no enabled factor. SQLite takes no `FOR UPDATE`, and a boolean
 * bound in raw SQL is normalised differently by each driver, so the enabled test
 * is the delegate read that follows the lock rather than the lock predicate.
 */
async function lockEnabledTwoFA(
  tx: Prisma.TransactionClient,
  engine: DatabaseEngine,
  userId: number,
): Promise<{ id: number }> {
  if ((await lockForUpdate(tx, engine, 'two_fas', 'user_id = ? AND deleted_at IS NULL', [userId])) === 0) {
    throw new TwoFANotEnabledError();
  }
  const enabled = await tx.twoFA.findFirst({
    where: { user_id: userId, is_enabled: true, deleted_at: null },
    select: { id: true },
  });
  if (!enabled) throw new TwoFANotEnabledError();
  return enabled;
}
