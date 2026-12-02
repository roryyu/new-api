/**
 * The authentication-facing slice of `model/user.go`, `model/user_cache.go` and
 * `model/user_auth_cache.go`.
 *
 * Only what the session layer reads is ported here: the identity fields a
 * ceremony decides on, and the compare-and-swap that raises a user's
 * `auth_version` when a security factor changes. Wallet, profile and admin
 * queries belong to their own files and are not duplicated here.
 *
 * The Redis user cache (`model/user_cache.go`'s `cacheGetUserBase`,
 * `populateUserCache`, the auth-version floor and `authCacheMAC`) lives in
 * `service/user-cache.ts` because it needs a connection and a lifecycle. The
 * model reaches it through `model/auth-cache-port.ts`; with nothing registered —
 * Redis disabled, or a unit test — the database answers every request and is the
 * only authority. That is the fail-closed direction: a cache this process does
 * not have is never consulted, while a stale cache could re-authorize a user
 * whose restrictive update is still pending.
 */

import type { Prisma } from '../../generated/sqlite';

import { USER_STATUS_ENABLED } from '../common/constants';
import type { DatabaseEngine } from '../db/dsn';
import { authCachePort } from './auth-cache-port';
import { lockForUpdate } from './sql-lock';

/** `model/user_auth_cache.go:25` `ErrUserAuthVersionConflict`. */
export class UserAuthVersionConflictError extends Error {
  constructor() {
    super('user authentication version update conflicted');
    this.name = 'UserAuthVersionConflictError';
  }
}

/**
 * The `gorm.ErrRecordNotFound` that every read here reports. The session layer
 * distinguishes it from a dead row because the console maps them differently:
 * a missing user is a server-side inconsistency, a disabled one is an
 * authentication failure.
 */
export class UserNotFoundError extends Error {
  constructor() {
    super('record not found');
    this.name = 'UserNotFoundError';
  }
}

/**
 * `model/user_cache.go:16` `UserBase` — the fields the gateway authorizes and
 * prices with, minus anything a credential or a secret. `CacheSchema`,
 * `CacheExpiresAt` and `CacheMAC` exist only to sign a Redis hash and stay out.
 */
export interface UserBase {
  id: number;
  group: string;
  email: string;
  quota: number;
  status: number;
  role: number;
  username: string;
  setting: string;
  authVersion: number;
}

/**
 * `model/user_cache.go:100` `GetUserCache`: the authorization read every hot
 * path uses. With a registered cache this is cache-first; otherwise it is the
 * database projection below, which is Go's `common.RedisEnabled == false` branch.
 */
export async function getUserCache(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<UserBase> {
  const port = authCachePort();
  if (port === null) return readUserBaseFromDb(executor, userId);
  return port.readUser(executor, userId);
}

/**
 * The database half of `GetUserCache`, which without Redis is exactly
 * `GetUserById` mapped through `ToBaseUser`.
 *
 * Two Go behaviours are kept because later callers depend on them: the password
 * and the legacy `access_token` columns are never selected, and a soft-deleted
 * user is not readable, because GORM's default scope excludes `deleted_at`
 * rows and Prisma has no such scope to inherit.
 */
export async function readUserBaseFromDb(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<UserBase> {
  // `model/user.go:506` refuses the zero id before it reaches the database.
  if (userId === 0) throw new Error('ID is empty!');
  const row = await executor.user.findFirst({
    where: { id: userId, deleted_at: null },
    select: {
      id: true,
      username: true,
      role: true,
      status: true,
      email: true,
      group: true,
      quota: true,
      setting: true,
      auth_version: true,
    },
  });
  if (!row) throw new UserNotFoundError();
  return {
    id: row.id,
    group: row.group,
    email: row.email,
    quota: Number(row.quota),
    status: row.status,
    role: row.role,
    username: row.username,
    setting: row.setting,
    authVersion: Number(row.auth_version),
  };
}

/** `model/user.go`'s enablement test, spelled once for the auth paths. */
export function isUserEnabled(user: Pick<UserBase, 'status'>): boolean {
  return user.status === USER_STATUS_ENABLED;
}

/** The credential-bearing projection `model/user.go:ValidateAndFill` reads. */
export interface PasswordLoginUser {
  id: number;
  username: string;
  password: string;
  status: number;
  authVersion: number;
}

/**
 * `model/user.go:ValidateAndFill`: username or email identifies an account, but
 * the password is verified by the caller and is never included in a response.
 * Soft-deleted rows are invisible, and the primary-key order matches GORM's
 * `First` when a legacy database contains duplicate email values.
 */
export async function getPasswordLoginUser(
  executor: Prisma.TransactionClient,
  identifier: string,
): Promise<PasswordLoginUser | null> {
  if (identifier === '') return null;
  const row = await executor.user.findFirst({
    where: {
      deleted_at: null,
      OR: [{ username: identifier }, { email: identifier }],
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      username: true,
      password: true,
      status: true,
      auth_version: true,
    },
  });
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    password: row.password,
    status: row.status,
    authVersion: Number(row.auth_version),
  };
}

/** `common.PasswordLoginEnabled`: an absent option keeps Go's enabled default. */
export async function isPasswordLoginEnabled(executor: Prisma.TransactionClient): Promise<boolean> {
  const option = await executor.option.findUnique({
    where: { key: 'PasswordLoginEnabled' },
    select: { value: true },
  });
  return option === null || option.value === 'true';
}

/** `model.UserVerificationState`: a credential-free login-method projection. */
export interface UserVerificationState {
  userId: number;
  status: number;
  role: number;
  authVersion: number;
  hasPassword: boolean;
  hasTwoFA: boolean;
  twoFALocked: boolean;
  hasPasskey: boolean;
}

export async function getUserVerificationState(
  executor: Prisma.TransactionClient,
  engine: DatabaseEngine,
  userId: number,
  forUpdate = false,
): Promise<UserVerificationState> {
  if (userId <= 0) throw new UserNotFoundError();
  if (forUpdate && (await lockForUpdate(executor, engine, 'users', 'id = ?', [userId])) === 0) {
    throw new UserNotFoundError();
  }
  const [user, password, twoFA, passkey] = await Promise.all([
    executor.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { id: true, status: true, role: true, auth_version: true },
    }),
    executor.user.findFirst({
      where: { id: userId, deleted_at: null, password: { not: '' } },
      select: { id: true },
    }),
    executor.twoFA.findFirst({
      where: { user_id: userId, deleted_at: null, is_enabled: true },
      select: { locked_until: true },
    }),
    executor.passkeyCredential.findFirst({
      where: { user_id: userId, deleted_at: null },
      select: { id: true },
    }),
  ]);
  if (!user) throw new UserNotFoundError();
  return {
    userId: user.id,
    status: user.status,
    role: user.role,
    authVersion: Number(user.auth_version),
    hasPassword: password !== null,
    hasTwoFA: twoFA !== null,
    twoFALocked: twoFA !== null && twoFA.locked_until !== null && twoFA.locked_until.getTime() > Date.now(),
    hasPasskey: passkey !== null,
  };
}

/** `model/user.go:UpdateUserLastLoginAt`; the caller treats this as best effort. */
export async function updateUserLastLoginAt(
  executor: Prisma.TransactionClient,
  userId: number,
  nowSeconds: number,
): Promise<void> {
  await executor.user.updateMany({
    where: { id: userId, deleted_at: null },
    data: { last_login_at: BigInt(nowSeconds) },
  });
}

/**
 * `model/user.go:523` `GetSelfUserById` — the row a signed-in user is allowed to
 * see about themselves, which is the Go projection column for column.
 *
 * `has_password` is Go's `CASE WHEN password <> ''` expression. Prisma cannot
 * project a computed column portably across the three dialects, so the `password`
 * column is read and reduced to that boolean here; it never leaves this function,
 * which keeps the projection's actual guarantee — a self-read returns no secret —
 * intact.
 */
export interface SelfUser {
  id: number;
  username: string;
  display_name: string;
  role: number;
  status: number;
  email: string;
  github_id: string;
  discord_id: string;
  oidc_id: string;
  wechat_id: string;
  telegram_id: string;
  group: string;
  quota: number;
  used_quota: number;
  request_count: number;
  aff_code: string;
  aff_count: number;
  aff_quota: number;
  aff_history_quota: number;
  inviter_id: number;
  linux_do_id: string;
  setting: string;
  stripe_customer: string;
  auth_version: number;
  has_password: boolean;
}

export async function getSelfUserById(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<SelfUser> {
  if (userId === 0) throw new Error('ID is empty!');
  const row = await executor.user.findFirst({
    where: { id: userId, deleted_at: null },
    select: {
      id: true,
      username: true,
      display_name: true,
      role: true,
      status: true,
      email: true,
      github_id: true,
      discord_id: true,
      oidc_id: true,
      wechat_id: true,
      telegram_id: true,
      group: true,
      quota: true,
      used_quota: true,
      request_count: true,
      aff_code: true,
      aff_count: true,
      aff_quota: true,
      aff_history: true,
      inviter_id: true,
      linux_do_id: true,
      setting: true,
      stripe_customer: true,
      auth_version: true,
      password: true,
    },
  });
  if (!row) throw new UserNotFoundError();
  const { password, aff_history: affHistoryQuota, ...rest } = row;
  return {
    ...rest,
    quota: Number(row.quota),
    used_quota: Number(row.used_quota),
    aff_quota: Number(row.aff_quota),
    aff_history_quota: Number(affHistoryQuota),
    auth_version: Number(row.auth_version),
    has_password: password !== '',
  };
}

/**
 * `model/user_auth_cache.go:188` `IncrementUserAuthVersionWithTx`: lock the
 * row, publish the deny fence for the next version, then write that version only
 * if the row still holds the locked value.
 *
 * The compare target is the stored column, while the next value is derived from
 * `max(stored, 1)` — so a user row written with `auth_version` 0 moves to 2, not
 * 1, and a row that keeps changing underneath the loop fails after three
 * attempts instead of livelocking. Soft-deleted users are included, as Go's
 * `Unscoped()` does, because the same fail-closed path must also cover hard
 * deletion of an already soft-deleted user.
 *
 * The fence goes out before the write rather than after it: a transaction that
 * never commits has raised the floor for as long as its fence lives, so no node
 * can authorize the user from a snapshot taken while the change was undecided.
 */
export async function incrementUserAuthVersionWithTx(
  tx: Prisma.TransactionClient,
  engine: DatabaseEngine,
  userId: number,
): Promise<number> {
  if (userId <= 0) throw new Error('invalid user auth version update');
  for (let attempt = 0; attempt < 3; attempt++) {
    if ((await lockForUpdate(tx, engine, 'users', 'id = ?', [userId])) === 0) {
      throw new UserNotFoundError();
    }
    const row = await tx.user.findFirst({
      where: { id: userId },
      select: { auth_version: true },
    });
    if (!row) throw new UserNotFoundError();
    const current = Number(row.auth_version);
    const next = Math.max(current, 1) + 1;
    const port = authCachePort();
    if (port !== null) await port.fenceUserVersion(userId, next);
    const updated = await tx.user.updateMany({
      where: { id: userId, auth_version: BigInt(current) },
      data: { auth_version: BigInt(next) },
    });
    if (updated.count === 1) return next;
  }
  throw new UserAuthVersionConflictError();
}

/**
 * `model/user_auth_cache.go:216` `BumpUserAuthVersion`, the transaction-owning
 * variant used by password, role, status and security-factor changes that are
 * not already inside another transaction. After the commit it runs Go's
 * `PublishUserAuthCache` through the cache port so the next reader sees the new
 * version without waiting for the fence to expire; with no registered cache the
 * commit itself is the whole job.
 */
export async function bumpUserAuthVersion(
  runner: Prisma.TransactionClient & {
    $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
  },
  engine: DatabaseEngine,
  userId: number,
): Promise<number> {
  const next = await runner.$transaction((tx) => incrementUserAuthVersionWithTx(tx, engine, userId));
  const port = authCachePort();
  if (port !== null) await port.publishUser(runner, userId);
  return next;
}
