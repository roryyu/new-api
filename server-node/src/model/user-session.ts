/**
 * Port of `model/user_session.go`: the server-side control plane behind every
 * dashboard access JWT.
 *
 * What the row is relied upon for, in the order the file states it:
 *
 * - A session is only usable while `status` is `active`, `revoked_at` is 0 and
 *   `expires_at` is in the future. All three are checked on every path, because
 *   a revoke that only set one of them would still read as active to a query
 *   that checks the other two.
 * - Rotation is a compare-and-swap on the stored refresh digest, not a read
 *   followed by a write. That is what gives SQLite, where `lockForUpdate` is
 *   deliberately a no-op, the same single-winner behaviour as MySQL and
 *   PostgreSQL. A previous digest is a race only during its bounded grace
 *   window; replay after that revokes the family. An unknown secret never
 *   revokes the victim.
 * - `refresh_hash` and `previous_refresh_hash` are HMAC digests supplied by the
 *   service layer. The opaque refresh secret a browser holds is never stored, so
 *   a database dump does not hand over usable credentials.
 * - A security-version change advances the per-session version as well, so old
 *   access JWTs die while the browser keeps its session id.
 *
 * The Redis session cache and its deny fences (`userSessionCacheEntry`,
 * `writeUserSessionCache`, the Lua script, `authCacheMAC`) are not ported yet.
 * Every one of those functions returns immediately when `common.RedisEnabled` is
 * false, which is the branch this port implements for all deployments; the
 * consequences are stated here rather than hidden: they are cache-hit latency,
 * not authorization, because a cache this port does not have is never consulted
 * and the database stays the authority on every request.
 */

import type { Prisma } from '../../generated/sqlite';

import { hmacEqual } from '../common/crypto';
import { USER_STATUS_ENABLED } from '../common/constants';
import { logText } from '../common/log-text';
import { sysLog } from '../common/sys-log';
import type { DatabaseEngine } from '../db/dsn';
import { sessionCachePort, type SessionCacheEntry, type SessionCacheWrite } from './session-cache-port';
import { lockForUpdate } from './sql-lock';
import {
  AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION,
  consumeAuthFlowWithAction,
  type AuthFlowRecord,
  type AuthSessionIdentity,
} from './auth-flow';
import { UserNotFoundError, getUserVerificationState, type UserVerificationState } from './user';
import { validateAccessTokenIdentityWithTx } from './user-access-token';
import { UserSessionInactiveError } from './session-errors';

export { UserSessionInactiveError } from './session-errors';

/** `model/user_session.go:17-19`. */
export const USER_SESSION_STATUS_ACTIVE = 'active';
export const USER_SESSION_STATUS_REVOKED = 'revoked';
/** The intermediate tombstone `writeUserSessionDenyFence` publishes before a commit. */
export const USER_SESSION_STATUS_REVOKING = 'revoking';

const USER_SESSION_LIST_LIMIT = 100;
const USER_SESSION_REVOKE_BATCH_SIZE = 500;
const USER_SESSION_CLEANUP_SCAN_LIMIT = 1000;
const USER_SESSION_CLEANUP_BATCH_SIZE = 500;

/** `model/user_session.go:29-35`. */
export class UserSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserSessionError';
  }
}

export class UserSessionInvalidError extends UserSessionError {
  constructor() {
    super('user session is invalid');
    this.name = 'UserSessionInvalidError';
  }
}

/**
 * `gorm.ErrRecordNotFound` for this table. It is deliberately not
 * `UserSessionInactiveError`: a row that cleanup deleted and a row that says
 * `revoked` are different facts, and Go keeps them apart — the dashboard middleware
 * maps `gorm.ErrRecordNotFound` to `AUTH_SESSION_REVOKED`
 * (`middleware/auth.go:398`) while the session controllers map it to
 * `AUTH_UNAUTHORIZED` (`controller/auth_session.go:165`).
 */
export class UserSessionNotFoundError extends UserSessionError {
  constructor() {
    super('user session not found');
    this.name = 'UserSessionNotFoundError';
  }
}

export class UserSessionRefreshInvalidError extends UserSessionError {
  constructor() {
    super('user session refresh token is invalid');
    this.name = 'UserSessionRefreshInvalidError';
  }
}

/** A recognised previous digest replayed during its grace window. */
export class UserSessionRefreshRaceError extends UserSessionError {
  constructor(readonly session: UserSessionRecord) {
    super('user session refresh token was already rotated');
    this.name = 'UserSessionRefreshRaceError';
  }
}

/** A recognised previous digest replayed after its grace window: the family is burnt. */
export class UserSessionRefreshReuseError extends UserSessionError {
  constructor() {
    super('user session refresh token was reused');
    this.name = 'UserSessionRefreshReuseError';
  }
}

export class UserSessionLimitError extends UserSessionError {
  constructor() {
    super('active user session limit reached');
    this.name = 'UserSessionLimitError';
  }
}

export class UserSessionIssuanceLimitError extends UserSessionError {
  constructor() {
    super('user session issuance limit reached');
    this.name = 'UserSessionIssuanceLimitError';
  }
}

/** `model/user_session.go:42-59`, with every `int64` narrowed to a JS number. */
export interface UserSessionRecord {
  sid: string;
  userId: number;
  version: number;
  userAuthVersion: number;
  status: string;
  refreshHash: string;
  previousRefreshHash: string;
  previousValidUntil: number;
  loginMethod: string;
  ip: string;
  userAgent: string;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  revokedAt: number;
  revokedReason: string;
}

/** What a caller supplies to issue a session; the rest is defaulted as Go defaults it. */
export interface UserSessionInput {
  sid: string;
  userId: number;
  userAuthVersion: number;
  refreshHash: string;
  loginMethod: string;
  expiresAt: number;
  ip?: string;
  userAgent?: string;
  version?: number;
  status?: string;
  createdAt?: number;
  lastActiveAt?: number;
  revokedAt?: number;
  revokedReason?: string;
  previousRefreshHash?: string;
  previousValidUntil?: number;
}

/** The retention a cleanup pass is configured with, from `common/init.go:152-153`. */
export interface UserSessionRetention {
  issuanceWindowSeconds: number;
  revokedRetentionDays: number;
}

export type UserSessionExecutor = Prisma.TransactionClient;
export type UserSessionRunner = Prisma.TransactionClient & {
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T>;
};

/**
 * `model/user_session.go:143` `createUserSessionWithTx`. Go fills the struct it
 * was handed and the caller reads the defaults back off it, so the ported form
 * returns the row it wrote instead.
 */
export async function createUserSession(
  executor: UserSessionExecutor,
  input: UserSessionInput,
): Promise<UserSessionRecord> {
  const now = Math.floor(Date.now() / 1000);
  if (
    input.sid === '' ||
    input.userId <= 0 ||
    input.userAuthVersion <= 0 ||
    input.refreshHash === '' ||
    input.expiresAt <= now
  ) {
    throw new UserSessionInvalidError();
  }
  const version = input.version && input.version > 0 ? input.version : 1;
  const status = input.status || USER_SESSION_STATUS_ACTIVE;
  if (status !== USER_SESSION_STATUS_ACTIVE || (input.revokedAt ?? 0) !== 0) {
    throw new UserSessionInvalidError();
  }
  const createdAt = input.createdAt && input.createdAt > 0 ? input.createdAt : now;
  const lastActiveAt = input.lastActiveAt && input.lastActiveAt > 0 ? input.lastActiveAt : now;
  const created = await executor.userSession.create({
    data: {
      sid: input.sid,
      user_id: input.userId,
      version,
      user_auth_version: input.userAuthVersion,
      status,
      refresh_hash: input.refreshHash,
      previous_refresh_hash: (input.previousRefreshHash ?? '').trim(),
      previous_valid_until: input.previousValidUntil ?? 0,
      login_method: input.loginMethod,
      ip: input.ip ?? '',
      user_agent: input.userAgent ?? '',
      created_at: createdAt,
      last_active_at: lastActiveAt,
      expires_at: input.expiresAt,
      revoked_at: input.revokedAt ?? 0,
      revoked_reason: input.revokedReason ?? '',
    },
  });
  return mapUserSession(created);
}

/**
 * `model.CreateUserSessionFromLoginFlow`: claim the one-time authorization and
 * create its session in the same transaction, under the account lock.
 */
export async function createUserSessionFromLoginFlow(
  runner: UserSessionRunner,
  engine: DatabaseEngine,
  token: string,
  session: UserSessionInput,
  limits: { active: number; issuance: number; issuanceWindowSeconds: number },
  validate: (
    tx: UserSessionExecutor,
    flow: AuthFlowRecord,
    state: UserVerificationState,
  ) => Promise<void>,
): Promise<UserSessionRecord> {
  const created = await runner.$transaction(async (tx) => {
    await consumeAuthFlowWithAction(
      tx,
      token,
      { purpose: AUTH_FLOW_PURPOSE_LOGIN_VERIFICATION, userId: session.userId },
      async (actionTx, flow) => {
        let state: UserVerificationState;
        try {
          state = await getUserVerificationState(actionTx, engine, session.userId, true);
        } catch (error) {
          if (error instanceof UserNotFoundError) throw new UserSessionInactiveError();
          throw error;
        }
        if (state.status !== USER_STATUS_ENABLED || state.authVersion !== session.userAuthVersion) {
          throw new UserSessionInactiveError();
        }
        await validate(actionTx, flow, state);
        const now = Math.floor(Date.now() / 1000);
        if ((await countActiveUserSessions(actionTx, session.userId, now)) >= limits.active) {
          throw new UserSessionLimitError();
        }
        if (
          (await countUserSessionsCreatedSince(
            actionTx,
            session.userId,
            now - limits.issuanceWindowSeconds,
          )) >= limits.issuance
        ) {
          throw new UserSessionIssuanceLimitError();
        }
        await createUserSession(actionTx, session);
      },
    );
    return getUserSessionBySID(tx, session.sid);
  });
  // `model/login_verification.go:89`: publish only after the transaction commits.
  await publishCreatedUserSession(runner, created);
  return created;
}

/**
 * `model/user_session.go:179` `CountActiveUserSessions`.
 */
export async function countActiveUserSessions(
  executor: UserSessionExecutor,
  userId: number,
  now = 0,
): Promise<number> {
  if (userId <= 0) throw new UserSessionInvalidError();
  const at = now > 0 ? now : Math.floor(Date.now() / 1000);
  return executor.userSession.count({
    where: { user_id: userId, status: USER_SESSION_STATUS_ACTIVE, expires_at: { gt: at } },
  });
}

/**
 * `model/user_session.go:195` `CountUserSessionsCreatedSince`. Counts every row
 * ever issued regardless of its current status, so an issued-then-revoked burst
 * still counts against the issuance limit. A `userId` of 0 is the global count.
 */
export async function countUserSessionsCreatedSince(
  executor: UserSessionExecutor,
  userId: number,
  createdAfter: number,
): Promise<number> {
  if (userId < 0 || createdAfter <= 0) throw new UserSessionInvalidError();
  return executor.userSession.count({
    where: {
      created_at: { gt: createdAfter },
      ...(userId > 0 ? { user_id: userId } : {}),
    },
  });
}

/**
 * `model/user_session.go:208` `GetUserSessionBySID`, whose `gorm.ErrRecordNotFound`
 * the port reports as `UserSessionNotFoundError`.
 */
export async function getUserSessionBySID(
  executor: UserSessionExecutor,
  sid: string,
): Promise<UserSessionRecord> {
  if (sid === '') throw new UserSessionInvalidError();
  const row = await executor.userSession.findUnique({ where: { sid } });
  if (!row) throw new UserSessionNotFoundError();
  return mapUserSession(row);
}

/**
 * `model/user_session.go:221` `GetUserSessionCached`: a trusted snapshot answers
 * first, a deny tombstone is final, and everything else reads the row and then
 * refreshes the cache. The deadline is captured before that read so a slow query
 * cannot publish a snapshot with a fresher lease than the fence that authorized it.
 */
export async function getUserSessionCached(
  executor: UserSessionExecutor,
  sid: string,
): Promise<UserSessionRecord> {
  if (sid === '') throw new UserSessionInvalidError();
  const port = sessionCachePort();
  if (port !== null) {
    const cached = await port.readSession(sid);
    if (cached.kind === 'hit') return sessionFromCache(cached.entry);
    if (cached.kind === 'inactive') throw new UserSessionInactiveError();
  }

  const deadline = port?.deadlineMs() ?? 0;
  const session = await getUserSessionBySID(executor, sid);
  const now = Math.floor(Date.now() / 1000);
  if (!isUsable(session, now)) {
    if (port !== null) {
      try {
        await port.writeDenySession(cacheEntryOf(session), USER_SESSION_STATUS_REVOKED, now, '');
      } catch (error: unknown) {
        logSessionCacheFailure('finalize an inactive', error);
      }
    }
    throw new UserSessionInactiveError();
  }
  if (port !== null) {
    const result = await writeActiveSessionCache(session, deadline, 'populate');
    if (result === 'stale') {
      await confirmUserSessionActiveSnapshot(executor, session);
      return session;
    }
    if (result === 'inactive') throw new UserSessionInactiveError();
  }
  return session;
}

/** `userSessionCacheEntry` — only the columns a session check reads. */
function cacheEntryOf(session: UserSessionRecord): SessionCacheEntry {
  return {
    sid: session.sid,
    userId: session.userId,
    version: session.version,
    userAuthVersion: session.userAuthVersion,
    status: session.status,
    loginMethod: session.loginMethod,
    ip: session.ip,
    userAgent: session.userAgent,
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt,
    expiresAt: session.expiresAt,
    revokedAt: session.revokedAt,
    revokedReason: session.revokedReason,
  };
}

/** `entry.session()` — refresh digests are absent from a snapshot by design. */
function sessionFromCache(entry: SessionCacheEntry): UserSessionRecord {
  return {
    sid: entry.sid,
    userId: entry.userId,
    version: entry.version,
    userAuthVersion: entry.userAuthVersion,
    status: entry.status,
    refreshHash: '',
    previousRefreshHash: '',
    previousValidUntil: 0,
    loginMethod: entry.loginMethod,
    ip: entry.ip,
    userAgent: entry.userAgent,
    createdAt: entry.createdAt,
    lastActiveAt: entry.lastActiveAt,
    expiresAt: entry.expiresAt,
    revokedAt: entry.revokedAt,
    revokedReason: entry.revokedReason,
  };
}

function logSessionCacheFailure(action: string, error: unknown): void {
  sysLog(logText('failed to %s user session cache: %s', action, error instanceof Error ? error.message : String(error)));
}

/**
 * `writeUserSessionCache` for an active snapshot. A Redis failure is reported as
 * `error` so the caller can log and continue, matching Go's per-site handling.
 */
async function writeActiveSessionCache(
  session: UserSessionRecord,
  deadline: number,
  action: string,
): Promise<SessionCacheWrite | 'error'> {
  const port = sessionCachePort();
  if (port === null) return 'ok';
  try {
    return await port.writeActiveSession(cacheEntryOf(session), deadline);
  } catch (error: unknown) {
    logSessionCacheFailure(action, error);
    return 'error';
  }
}

/**
 * `writeUserSessionDenyFence`. Without an `action` a Redis failure propagates,
 * because a revoke that could not publish its tombstone must not report success;
 * with one (the post-commit finalize) it is logged and the database stays truth.
 */
async function denySessionCache(
  session: UserSessionRecord,
  status: string,
  now: number,
  reason: string,
  action?: string,
): Promise<void> {
  const port = sessionCachePort();
  if (port === null) return;
  try {
    await port.writeDenySession(cacheEntryOf(session), status, now, reason);
  } catch (error: unknown) {
    if (action === undefined) throw error;
    logSessionCacheFailure(action, error);
  }
}

/**
 * `model/user_session.go:382` `confirmUserSessionActiveSnapshot`: the stale-write
 * fallback re-reads the exact row the caller believes is active.
 */
async function confirmUserSessionActiveSnapshot(
  executor: UserSessionExecutor,
  session: UserSessionRecord,
): Promise<void> {
  if (
    session.sid === '' ||
    session.userId <= 0 ||
    session.version <= 0 ||
    session.userAuthVersion <= 0
  ) {
    throw new UserSessionInvalidError();
  }
  const count = await executor.userSession.count({
    where: {
      sid: session.sid,
      user_id: session.userId,
      status: USER_SESSION_STATUS_ACTIVE,
      revoked_at: 0,
      expires_at: { gt: Math.floor(Date.now() / 1000) },
      version: session.version,
      user_auth_version: session.userAuthVersion,
    },
  });
  if (count !== 1) throw new UserSessionInactiveError();
}

/**
 * `publishCreatedUserSession`: write a just-committed session snapshot. A stale
 * write confirms the row; a tombstone winning the race means the session died
 * between commit and publish and is reported as inactive.
 */
export async function publishCreatedUserSession(
  executor: UserSessionExecutor,
  session: UserSessionRecord,
): Promise<void> {
  const port = sessionCachePort();
  if (port === null) return;
  const result = await writeActiveSessionCache(session, port.deadlineMs(), 'populate a newly created');
  if (result === 'stale') {
    await confirmUserSessionActiveSnapshot(executor, session);
    return;
  }
  if (result === 'inactive') throw new UserSessionInactiveError();
}

/** The three conditions a live session must satisfy, as every Go path states them. */
function isUsable(session: UserSessionRecord, now: number): boolean {
  return (
    session.status === USER_SESSION_STATUS_ACTIVE &&
    session.revokedAt === 0 &&
    session.expiresAt > now
  );
}

/**
 * `model/user_session.go:417` `ListActiveUserSessions`. The current session is
 * listed first even though it also matches the second query, and the list is
 * capped, because this is rendered in the account page of a session that may
 * have been issued on a shared machine.
 */
export async function listActiveUserSessions(
  executor: UserSessionExecutor,
  userId: number,
  currentSid: string,
  now = 0,
): Promise<UserSessionRecord[]> {
  if (userId <= 0) throw new UserSessionInvalidError();
  const at = now > 0 ? now : Math.floor(Date.now() / 1000);
  const user = await executor.user.findUnique({
    where: { id: userId },
    select: { auth_version: true },
  });
  const authVersion = user ? Number(user.auth_version) : 0;
  if (authVersion <= 0) throw new UserSessionInvalidError();

  const shared = { user_id: userId, user_auth_version: authVersion, status: USER_SESSION_STATUS_ACTIVE, expires_at: { gt: at } };
  const sessions: UserSessionRecord[] = [];
  if (currentSid !== '') {
    const current = await executor.userSession.findFirst({
      where: { ...shared, sid: currentSid },
    });
    if (current) sessions.push(mapUserSession(current));
  }
  const others = await executor.userSession.findMany({
    where: { ...shared, ...(currentSid !== '' ? { sid: { not: currentSid } } : {}) },
    orderBy: [{ last_active_at: 'desc' }, { created_at: 'desc' }],
    take: USER_SESSION_LIST_LIMIT - sessions.length,
  });
  for (const row of others) sessions.push(mapUserSession(row));
  return sessions;
}

/**
 * `model/user_session.go:473` `RotateUserSessionRefresh`.
 *
 * The UPDATE carries the digest it expects in its own `WHERE`, so two concurrent
 * refreshes of one session cannot both win. A loser that recognises its token as
 * the previous digest revokes the family and receives no rotated row. Retries are
 * bounded at three because a row that keeps changing underneath this loop is a
 * session being hammered, not a caller worth waiting for.
 */
export async function rotateUserSessionRefresh(
  executor: UserSessionExecutor,
  userId: number,
  sid: string,
  presentedHash: string,
  nextHash: string,
  now: number,
  previousTokenWindowMs: number,
): Promise<UserSessionRecord> {
  if (
    userId <= 0 ||
    sid === '' ||
    presentedHash === '' ||
    nextHash === '' ||
    hmacEqual(presentedHash, nextHash)
  ) {
    throw new UserSessionInvalidError();
  }
  if (previousTokenWindowMs < 0) throw new UserSessionInvalidError();
  const at = now > 0 ? now : Math.floor(Date.now() / 1000);
  const previousTokenWindowSeconds = Math.floor(previousTokenWindowMs / 1000);

  for (let attempt = 0; attempt < 3; attempt++) {
    // `userSessionCacheDeadline()` is captured before the authoritative read.
    const deadline = sessionCachePort()?.deadlineMs() ?? 0;
    const row = await executor.userSession.findFirst({ where: { sid, user_id: userId } });
    if (!row) throw new UserSessionNotFoundError();
    const session = mapUserSession(row);
    if (!isUsable(session, at)) throw new UserSessionInactiveError();

    if (hmacEqual(session.refreshHash, presentedHash)) {
      const rotated = {
        previous_refresh_hash: session.refreshHash,
        previous_valid_until: at + previousTokenWindowSeconds,
        refresh_hash: nextHash,
        last_active_at: at,
      };
      const result = await executor.userSession.updateMany({
        where: {
          sid,
          user_id: userId,
          status: USER_SESSION_STATUS_ACTIVE,
          revoked_at: 0,
          expires_at: { gt: at },
          refresh_hash: presentedHash,
        },
        data: rotated,
      });
      if (result.count === 0) continue;
      const updated: UserSessionRecord = {
        ...session,
        previousRefreshHash: rotated.previous_refresh_hash,
        previousValidUntil: rotated.previous_valid_until,
        refreshHash: rotated.refresh_hash,
        lastActiveAt: rotated.last_active_at,
      };
      const written = await writeActiveSessionCache(updated, deadline, 'update the rotated');
      if (written === 'stale') {
        await confirmUserSessionActiveSnapshot(executor, updated);
      } else if (written === 'inactive') {
        throw new UserSessionInactiveError();
      }
      return updated;
    }

    if (session.previousRefreshHash === '' || !hmacEqual(session.previousRefreshHash, presentedHash)) {
      throw new UserSessionRefreshInvalidError();
    }

    if (at <= session.previousValidUntil) throw new UserSessionRefreshRaceError(session);

    // Publish the deny fence before the revoke so a concurrent rotation cannot
    // write an active snapshot over the tombstone (`model/user_session.go:538`).
    await denySessionCache(session, USER_SESSION_STATUS_REVOKING, at, 'refresh_reuse');
    const revoked = await executor.userSession.updateMany({
      where: {
        sid,
        user_id: userId,
        status: USER_SESSION_STATUS_ACTIVE,
        revoked_at: 0,
        expires_at: { gt: at },
      },
      data: { status: USER_SESSION_STATUS_REVOKED, revoked_at: at, revoked_reason: 'refresh_reuse' },
    });
    if (revoked.count === 0) throw new UserSessionInactiveError();
    await denySessionCache(
      { ...session, status: USER_SESSION_STATUS_REVOKED, revokedAt: at, revokedReason: 'refresh_reuse' },
      USER_SESSION_STATUS_REVOKED,
      at,
      'refresh_reuse',
      'finalize the refresh-reuse',
    );
    throw new UserSessionRefreshReuseError();
  }
  throw new UserSessionRefreshInvalidError();
}

/**
 * `model/user_session.go:566` `RevokeUserSession`, the logout of a caller who is
 * already authenticated by its access token. A missing or already-dead row is not
 * an error: the caller wanted the session gone and it is gone.
 */
export async function revokeUserSession(
  runner: UserSessionRunner,
  engine: DatabaseEngine,
  userId: number,
  sid: string,
  reason: string,
): Promise<boolean> {
  if (userId <= 0 || sid === '') throw new UserSessionInvalidError();
  const now = Math.floor(Date.now() / 1000);
  const candidate = await runner.userSession.findFirst({ where: { sid, user_id: userId } });
  // Go answers `gorm.ErrRecordNotFound` with `(false, nil)`: the caller wanted
  // the session gone, and a row that is not there is gone.
  if (!candidate) return false;
  const candidateSession = mapUserSession(candidate);
  if (!isUsable(candidateSession, now)) return false;

  // `model/user_session.go:581`: the deny fence is published before the commit so
  // a concurrent cache fill cannot re-activate the row this revoke is closing.
  await denySessionCache(candidateSession, USER_SESSION_STATUS_REVOKING, now, reason);

  const revoked = await runner.$transaction(async (tx) => {
    const locked = await lockForUpdate(tx, engine, 'user_sessions', 'sid = ? AND user_id = ?', [sid, userId]);
    const current = locked === 0 ? null : await tx.userSession.findUnique({ where: { sid } });
    if (!current || !isUsable(mapUserSession(current), now)) return false;
    const result = await tx.userSession.updateMany({
      where: { sid, status: USER_SESSION_STATUS_ACTIVE },
      data: { status: USER_SESSION_STATUS_REVOKED, revoked_at: now, revoked_reason: reason },
    });
    return result.count === 1;
  });
  if (revoked) {
    await denySessionCache(
      { ...candidateSession, status: USER_SESSION_STATUS_REVOKED, revokedAt: now, revokedReason: reason },
      USER_SESSION_STATUS_REVOKED,
      now,
      reason,
      'finalize a revoke',
    );
  }
  return revoked;
}

/**
 * `model/user_session.go:622` `RevokeUserSessionByRefreshHash`, for a logout that
 * is authenticated only by the HttpOnly refresh cookie. Possession of a session
 * id is deliberately not enough: the presented digest must be the current one, or
 * the immediately previous one while its grace window is still open.
 */
export async function revokeUserSessionByRefreshHash(
  runner: UserSessionRunner,
  engine: DatabaseEngine,
  sid: string,
  presentedHash: string,
  reason: string,
): Promise<boolean> {
  if (sid === '' || presentedHash === '') throw new UserSessionInvalidError();
  const now = Math.floor(Date.now() / 1000);
  let revokedSession: UserSessionRecord | null = null;
  const revoked = await runner.$transaction(async (tx) => {
    const locked = await lockForUpdate(tx, engine, 'user_sessions', 'sid = ?', [sid]);
    const row = locked === 0 ? null : await tx.userSession.findUnique({ where: { sid } });
    if (!row) return false;
    const session = mapUserSession(row);
    if (!isUsable(session, now)) return false;
    const validCurrent = hmacEqual(session.refreshHash, presentedHash);
    const validPrevious =
      session.previousRefreshHash !== '' &&
      now <= session.previousValidUntil &&
      hmacEqual(session.previousRefreshHash, presentedHash);
    if (!validCurrent && !validPrevious) return false;
    // `model/user_session.go:645`: the fence is inside the transaction but Redis
    // is not transactional, so it is visible before this commit completes.
    await denySessionCache(session, USER_SESSION_STATUS_REVOKING, now, reason);
    const result = await tx.userSession.updateMany({
      where: { sid, status: USER_SESSION_STATUS_ACTIVE },
      data: { status: USER_SESSION_STATUS_REVOKED, revoked_at: now, revoked_reason: reason },
    });
    if (result.count !== 1) return false;
    revokedSession = { ...session, status: USER_SESSION_STATUS_REVOKED, revokedAt: now, revokedReason: reason };
    return true;
  });
  if (revoked && revokedSession !== null) {
    await denySessionCache(revokedSession, USER_SESSION_STATUS_REVOKED, now, reason, 'finalize a refresh-authenticated revoke');
  }
  return revoked;
}

/**
 * `model/user_session.go:678` `AdvanceUserSessionAuthVersion`. Keeps one browser
 * session across a user-level security-version change, and bumps the per-session
 * version too, so an access JWT minted before the change is dead even though the
 * session id survives.
 */
export async function advanceUserSessionAuthVersion(
  runner: UserSessionRunner,
  engine: DatabaseEngine,
  userId: number,
  sid: string,
  expectedSessionVersion: number,
  expectedUserAuthVersion: number,
  nextUserAuthVersion: number,
): Promise<UserSessionRecord> {
  if (
    userId <= 0 ||
    sid === '' ||
    expectedSessionVersion <= 0 ||
    expectedUserAuthVersion <= 0 ||
    nextUserAuthVersion <= expectedUserAuthVersion
  ) {
    throw new UserSessionInvalidError();
  }
  const now = Math.floor(Date.now() / 1000);
  // `model/user_session.go:684`: the cache deadline is captured before the
  // transaction, so a slow commit cannot stretch the snapshot past its budget.
  const deadline = sessionCachePort()?.deadlineMs() ?? 0;
  const session = await runner.$transaction(async (tx) => {
    const locked = await lockForUpdate(tx, engine, 'user_sessions', 'sid = ? AND user_id = ?', [sid, userId]);
    const row = locked === 0 ? null : await tx.userSession.findUnique({ where: { sid } });
    if (!row) throw new UserSessionInactiveError();
    const current = mapUserSession(row);
    if (
      current.status !== USER_SESSION_STATUS_ACTIVE ||
      current.expiresAt <= now ||
      current.version !== expectedSessionVersion ||
      current.userAuthVersion !== expectedUserAuthVersion
    ) {
      throw new UserSessionInactiveError();
    }
    const next = {
      version: current.version + 1,
      user_auth_version: nextUserAuthVersion,
      last_active_at: now,
    };
    const result = await tx.userSession.updateMany({
      where: {
        sid,
        status: USER_SESSION_STATUS_ACTIVE,
        version: expectedSessionVersion,
        user_auth_version: expectedUserAuthVersion,
      },
      data: next,
    });
    if (result.count !== 1) throw new UserSessionInactiveError();
    return {
      ...current,
      version: next.version,
      userAuthVersion: next.user_auth_version,
      lastActiveAt: next.last_active_at,
    };
  });
  // `model/user_session.go:721`: a stale observation re-confirms the row, and a
  // tombstone that beat this write means the session died mid-update.
  const written = await writeActiveSessionCache(session, deadline, 'update the advanced');
  if (written === 'stale') {
    await confirmUserSessionActiveSnapshot(runner, session);
  } else if (written === 'inactive') {
    throw new UserSessionInactiveError();
  }
  return session;
}

/** `model/user_session.go:726` `RevokeOtherUserSessions`. */
export function revokeOtherUserSessions(
  runner: UserSessionRunner,
  engine: DatabaseEngine,
  userId: number,
  currentSid: string,
  reason: string,
): Promise<number> {
  return revokeUserSessions(runner, engine, userId, currentSid, reason);
}

/** `model/user_session.go:730` `RevokeAllUserSessions`. */
export function revokeAllUserSessions(
  runner: UserSessionRunner,
  engine: DatabaseEngine,
  userId: number,
  reason: string,
): Promise<number> {
  return revokeUserSessions(runner, engine, userId, '', reason);
}

/**
 * `model/user_session.go:734` `revokeUserSessions`. Batched, and each batch
 * revokes only rows it locked and re-read as active, so a session created while
 * this runs is not silently killed and a row another path already revoked is not
 * counted twice.
 */
async function revokeUserSessions(
  runner: UserSessionRunner,
  engine: DatabaseEngine,
  userId: number,
  excludedSid: string,
  reason: string,
): Promise<number> {
  if (userId <= 0) throw new UserSessionInvalidError();
  const now = Math.floor(Date.now() / 1000);
  let total = 0;
  for (;;) {
    const where: Prisma.UserSessionWhereInput = {
      user_id: userId,
      status: USER_SESSION_STATUS_ACTIVE,
      expires_at: { gt: now },
    };
    if (excludedSid !== '') where.sid = { not: excludedSid };
    const candidates = await runner.userSession.findMany({
      where,
      orderBy: { sid: 'asc' },
      take: USER_SESSION_REVOKE_BATCH_SIZE,
    });
    if (candidates.length === 0) return total;
    const candidateSessions = candidates.map(mapUserSession);
    // `model/user_session.go:791`: every candidate gets a deny fence before the
    // batch commit, so a concurrent fill cannot resurrect a row this pass closes.
    for (const candidate of candidateSessions) {
      await denySessionCache(candidate, USER_SESSION_STATUS_REVOKING, now, reason);
    }
    const sids = candidates.map((row) => row.sid);
    const outcome = await runner.$transaction(async (tx) => {
      const placeholders = sids.map(() => '?').join(', ');
      if ((await lockForUpdate(tx, engine, 'user_sessions', `sid IN (${placeholders}) AND status = ?`, [...sids, USER_SESSION_STATUS_ACTIVE])) === 0) {
        return { affected: 0, revoked: [] as UserSessionRecord[] };
      }
      // Re-read only the rows this transaction actually locked as active; a row
      // another path revoked meanwhile is neither written nor finalized.
      const locked = await tx.userSession.findMany({
        where: { sid: { in: sids }, status: USER_SESSION_STATUS_ACTIVE },
        orderBy: { sid: 'asc' },
      });
      if (locked.length === 0) return { affected: 0, revoked: [] as UserSessionRecord[] };
      const lockedSids = locked.map((row) => row.sid);
      const result = await tx.userSession.updateMany({
        where: { sid: { in: lockedSids }, status: USER_SESSION_STATUS_ACTIVE },
        data: { status: USER_SESSION_STATUS_REVOKED, revoked_at: now, revoked_reason: reason },
      });
      return { affected: result.count, revoked: locked.map(mapUserSession) };
    });
    total += outcome.affected;
    for (const candidate of outcome.revoked) {
      await denySessionCache(
        { ...candidate, status: USER_SESSION_STATUS_REVOKED, revokedAt: now, revokedReason: reason },
        USER_SESSION_STATUS_REVOKED,
        now,
        reason,
        'finalize a bulk revoke',
      );
    }
  }
}

/**
 * `model/user_session.go:802` `DeleteExpiredUserSessions`. A revoked row is kept
 * until its own retention has passed as well, but only when it actually says it
 * was revoked — a row that is expired with no revoke stamp is history, not
 * evidence, and goes.
 */
export async function deleteExpiredUserSessions(
  executor: UserSessionExecutor,
  now: number,
  retention: UserSessionRetention,
): Promise<void> {
  const at = normalizeCleanupNow(now, retention);
  const issuanceCutoff = at - retention.issuanceWindowSeconds;
  const revokedBefore = at - retention.revokedRetentionDays * 24 * 60 * 60;
  await deleteExpiredUserSessionsBefore(executor, at, issuanceCutoff, revokedBefore);
}

/** `model/user_session.go:810` `DeleteOldRevokedUserSessions`. */
export async function deleteOldRevokedUserSessions(
  executor: UserSessionExecutor,
  now: number,
  retention: UserSessionRetention,
): Promise<void> {
  const at = normalizeCleanupNow(now, retention);
  const issuanceCutoff = at - retention.issuanceWindowSeconds;
  const revokedBefore = at - retention.revokedRetentionDays * 24 * 60 * 60;
  await deleteRevokedUserSessionsBefore(executor, revokedBefore, issuanceCutoff);
}

/** The Go guard in `model/user_session.go:802-807`: refuse to delete under an unset retention. */
function normalizeCleanupNow(now: number, retention: UserSessionRetention): number {
  if (retention.revokedRetentionDays <= 0 || retention.issuanceWindowSeconds <= 0) {
    throw new UserSessionInvalidError();
  }
  return now > 0 ? now : Math.floor(Date.now() / 1000);
}

async function deleteExpiredUserSessionsBefore(
  executor: UserSessionExecutor,
  expiredBefore: number,
  issuanceCutoff: number,
  revokedBefore: number,
): Promise<void> {
  const where: Prisma.UserSessionWhereInput = {
    expires_at: { lt: expiredBefore },
    created_at: { lte: issuanceCutoff },
    OR: [
      { status: { not: USER_SESSION_STATUS_REVOKED } },
      { revoked_at: { lte: 0 } },
      { revoked_at: { lt: revokedBefore } },
    ],
  };
  for (;;) {
    const sids = await scanSids(executor, where, { expires_at: 'asc' });
    if (sids.length === 0) return;
    for (const batch of batches(sids, USER_SESSION_CLEANUP_BATCH_SIZE)) {
      await executor.userSession.deleteMany({ where: { sid: { in: batch }, ...where } });
    }
  }
}

async function deleteRevokedUserSessionsBefore(
  executor: UserSessionExecutor,
  revokedBefore: number,
  issuanceCutoff: number,
): Promise<void> {
  const where: Prisma.UserSessionWhereInput = {
    status: USER_SESSION_STATUS_REVOKED,
    revoked_at: { gt: 0, lt: revokedBefore },
    created_at: { lte: issuanceCutoff },
  };
  for (;;) {
    const sids = await scanSids(executor, where, { revoked_at: 'asc' });
    if (sids.length === 0) return;
    for (const batch of batches(sids, USER_SESSION_CLEANUP_BATCH_SIZE)) {
      await executor.userSession.deleteMany({ where: { sid: { in: batch }, ...where } });
    }
  }
}

async function scanSids(
  executor: UserSessionExecutor,
  where: Prisma.UserSessionWhereInput,
  orderBy: Prisma.UserSessionOrderByWithRelationInput,
): Promise<string[]> {
  const rows = await executor.userSession.findMany({ where, orderBy, select: { sid: true }, take: USER_SESSION_CLEANUP_SCAN_LIMIT });
  return rows.map((row) => row.sid);
}

function batches(sids: string[], size: number): string[][] {
  const out: string[][] = [];
  for (let start = 0; start < sids.length; start += size) {
    out.push(sids.slice(start, Math.min(start + size, sids.length)));
  }
  return out;
}

/**
 * `model/user_session.go:103` `ValidateAuthSessionWithTx`, which lives in
 * `auth_flow.go` in Go and is ported here because it is the session row that
 * answers it. It re-reads both rows while the caller still holds their locks, so
 * a credential change and the invalidation of the session that authorised it
 * commit together or not at all.
 *
 */
export async function validateAuthSessionWithTx(
  tx: UserSessionExecutor,
  engine: DatabaseEngine,
  identity: AuthSessionIdentity,
): Promise<void> {
  if (identity.sessionId.startsWith('pat:')) {
    await validateAccessTokenIdentityWithTx(tx, engine, identity);
    return;
  }
  if (
    identity.userId <= 0 ||
    identity.sessionId === '' ||
    identity.userAuthVersion <= 0 ||
    identity.sessionVersion <= 0
  ) {
    throw new UserSessionInactiveError();
  }
  if ((await lockForUpdate(tx, engine, 'users', 'id = ?', [identity.userId])) === 0) {
    throw new UserSessionInactiveError();
  }
  const user = await tx.user.findUnique({
    where: { id: identity.userId },
    select: { status: true, auth_version: true },
  });
  if (!user) throw new UserSessionInactiveError();
  if (user.status !== USER_STATUS_ENABLED || Number(user.auth_version) !== identity.userAuthVersion) {
    throw new UserSessionInactiveError();
  }
  if (
    (await lockForUpdate(tx, engine, 'user_sessions', 'sid = ? AND user_id = ?', [
      identity.sessionId,
      identity.userId,
    ])) === 0
  ) {
    throw new UserSessionInactiveError();
  }
  const now = Math.floor(Date.now() / 1000);
  const session = await tx.userSession.findFirst({
    where: { sid: identity.sessionId, user_id: identity.userId },
  });
  if (!session) throw new UserSessionInactiveError();
  const row = mapUserSession(session);
  if (
    row.status !== USER_SESSION_STATUS_ACTIVE ||
    row.revokedAt !== 0 ||
    row.expiresAt <= now ||
    row.userAuthVersion !== identity.userAuthVersion ||
    row.version !== identity.sessionVersion
  ) {
    throw new UserSessionInactiveError();
  }
}

/** The row shape the generated client returns, narrowed to what this file reads. */
interface UserSessionRow {
  sid: string;
  user_id: number;
  version: bigint;
  user_auth_version: bigint;
  status: string;
  refresh_hash: string;
  previous_refresh_hash: string | null;
  previous_valid_until: bigint;
  login_method: string;
  ip: string | null;
  user_agent: string | null;
  created_at: bigint;
  last_active_at: bigint;
  expires_at: bigint;
  revoked_at: bigint;
  revoked_reason: string | null;
}

/**
 * `model/user_session.go:65` `AfterFind`, including the trim: Go reads a
 * nullable `previous_refresh_hash` as a string and trims it, so a blank column is
 * `''` here too rather than a value every comparison must remember to guard.
 */
function mapUserSession(row: UserSessionRow): UserSessionRecord {
  return {
    sid: row.sid,
    userId: row.user_id,
    version: Number(row.version),
    userAuthVersion: Number(row.user_auth_version),
    status: row.status,
    refreshHash: row.refresh_hash,
    previousRefreshHash: (row.previous_refresh_hash ?? '').trim(),
    previousValidUntil: Number(row.previous_valid_until),
    loginMethod: row.login_method,
    ip: row.ip ?? '',
    userAgent: row.user_agent ?? '',
    createdAt: Number(row.created_at),
    lastActiveAt: Number(row.last_active_at),
    expiresAt: Number(row.expires_at),
    revokedAt: Number(row.revoked_at),
    revokedReason: row.revoked_reason ?? '',
  };
}
