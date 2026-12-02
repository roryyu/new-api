/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * Port of `model/user_cache.go` and `model/user_auth_cache.go`: the Redis user
 * hash the gateway authorizes and prices with, and the version fence that keeps
 * a stale snapshot from re-authorizing a user whose restrictive change has not
 * reached a decision yet.
 *
 * Three keys per user: the hash `user:{id}`, a short-lived pending fence
 * `auth:user:fence:{user:{id}}`, and a monotonic committed floor
 * `auth:user:version:{user:{id}}`. The fence and version keys reuse the cache
 * key as their Redis hash tag so the fill script and the floor `MGET` stay in
 * one slot on a sharded deployment.
 *
 * A cache entry is trusted only when its schema, signature, expiry and version
 * all hold; anything else is a miss and the caller reads the shared database.
 * Without Redis every method answers the way the Go code does when
 * `RedisEnabled` is false, so the database stays authoritative.
 *
 * Go's cache-side pre-consume (`model/quota_reserve.go`) stays in the database
 * here. Node applies a wallet debit in the same transaction as the reservation,
 * so a conditional `UPDATE` is the stricter overdraft guard; the cache mirrors
 * committed balances through `syncQuota` instead of leading them.
 */

import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import Redis from 'ioredis';
import type { Prisma } from '../../generated/sqlite';

import { cryptoSecret, generateHMACWithKey } from '../common/crypto';
import { marshal } from '../common/json';
import { logText } from '../common/log-text';
import { sessionSecret } from '../common/session-secret';
import { sysError, sysLog } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { setAuthCachePort, type AuthCachePort } from '../model/auth-cache-port';
import {
  setSessionCachePort,
  type SessionCacheEntry,
  type SessionCachePort,
  type SessionCacheRead,
  type SessionCacheWrite,
} from '../model/session-cache-port';
import { readUserBaseFromDb, type UserBase } from '../model/user';

/** `model/user_cache.go:14` `userCacheSchemaVersion`. */
export const USER_CACHE_SCHEMA_VERSION = 2;

/** `model/user_auth_cache.go:25` `ErrUserAuthCachePending`. */
export class UserAuthCachePendingError extends Error {
  constructor() {
    super('user authentication state update is pending');
    this.name = 'UserAuthCachePendingError';
  }
}

export { UserAuthVersionConflictError } from '../model/user';

/** `model/quota_reserve.go:11` `cacheQuotaResult`. */
export type CacheQuotaResult = 'ok' | 'insufficient' | 'miss';

/**
 * `model/user_cache.go:16` `UserBase` plus the four fields that exist only to
 * sign a hash. The credential columns are never part of it.
 */
export interface UserCacheEntry {
  id: number;
  group: string;
  email: string;
  quota: number;
  status: number;
  role: number;
  username: string;
  setting: string;
  authVersion: number;
  cacheSchema: number;
  cacheExpiresAt: number;
  cacheMAC: string;
}

/**
 * `model/user_auth_cache.go:66` the cache fill script, verbatim except for
 * `ARGV[15]`. Go promotes the incoming version into the durable floor and clears
 * its pending fence inside this script, which is sound for its post-commit
 * refresh but not for a fill triggered by an ordinary read: such a read can run
 * inside a transaction that later rolls back, and a floor raised above every
 * committed version would report `ErrUserAuthCachePending` for that user until
 * something else bumped the version. Only `publish` passes the promotion flag.
 */
const USER_CACHE_WRITE_SCRIPT = `
local incoming = tonumber(ARGV[1])
local pending = tonumber(redis.call('GET', KEYS[2]) or '0')
local committed = tonumber(redis.call('GET', KEYS[3]) or '0')
local current = tonumber(redis.call('HGET', KEYS[1], 'AuthVersion') or '0')
if pending > incoming or committed > incoming or current > incoming then
  return 0
end
if ARGV[15] == '1' then
  if committed < incoming then
    redis.call('SET', KEYS[3], ARGV[1])
  end
  if pending > 0 and pending <= incoming then
    redis.call('DEL', KEYS[2])
  end
end
if ARGV[10] == '0' and redis.call('EXISTS', KEYS[1]) == 0 then
  return 1
end
redis.call('HSET', KEYS[1],
  'Id', ARGV[2], 'Group', ARGV[3], 'Email', ARGV[4],
  'Status', ARGV[5], 'Role', ARGV[6], 'Username', ARGV[7],
  'Setting', ARGV[8], 'AuthVersion', ARGV[1], 'CacheSchema', ARGV[9],
  'CacheExpiresAt', ARGV[13], 'CacheMAC', ARGV[14])
if ARGV[10] == '1' and not string.match(redis.call('HGET', KEYS[1], 'Quota') or '', '^-?%d+$') then
  redis.call('HSET', KEYS[1], 'Quota', ARGV[11])
end
redis.call('EXPIRE', KEYS[1], ARGV[12])
return 1`;

/** `model/user_auth_cache.go:143` the pending fence script, verbatim. */
const USER_AUTH_FENCE_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local incoming = tonumber(ARGV[1])
if current < incoming then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
elseif current == incoming then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
elseif redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
end
return 1`;

/** `model/user_auth_cache.go:167` the committed floor script, verbatim. */
const COMMITTED_USER_AUTH_VERSION_SCRIPT = `
local incoming = tonumber(ARGV[1])
local committed = tonumber(redis.call('GET', KEYS[1]) or '0')
local pending = tonumber(redis.call('GET', KEYS[2]) or '0')
if committed < incoming then
  redis.call('SET', KEYS[1], ARGV[1])
end
if pending > 0 and pending <= incoming then
  redis.call('DEL', KEYS[2])
end
return 1`;

/** `model/quota_reserve.go:32` the guarded quota delta, verbatim. */
const USER_QUOTA_DELTA_SCRIPT = `
if tonumber(redis.call('HGET', KEYS[1], 'Id') or '0') ~= tonumber(ARGV[2])
  or tonumber(redis.call('HGET', KEYS[1], 'CacheSchema') or '0') ~= tonumber(ARGV[3])
  or redis.call('HEXISTS', KEYS[1], 'Quota') == 0 then
  return -1
end
redis.call('HINCRBY', KEYS[1], 'Quota', ARGV[1])
return 1`;

/** `model/user_session.go:21` `userSessionCacheSchema`. */
export const USER_SESSION_CACHE_SCHEMA = 1;

/**
 * `model/user_session.go:290` `writeUserSessionCache`'s script, verbatim. An
 * active snapshot may not overwrite a `revoking`/`revoked` tombstone and may not
 * lower `Version`; a deny tombstone uses the same HSET so the fields stay one
 * shape, and its TTL is relative (`PEXPIRE`) rather than an absolute deadline.
 */
const USER_SESSION_WRITE_SCRIPT = `
local current_status = redis.call('HGET', KEYS[1], 'Status')
local current_version = tonumber(redis.call('HGET', KEYS[1], 'Version') or '0')
if ARGV[5] == 'active' and (current_status == 'revoking' or current_status == 'revoked') then
  return 0
end
if current_version > tonumber(ARGV[3]) then
  return 0
end
redis.call('HSET', KEYS[1],
  'SID', ARGV[1], 'UserID', ARGV[2], 'Version', ARGV[3],
  'UserAuthVersion', ARGV[4], 'Status', ARGV[5],
  'LoginMethod', ARGV[6], 'IP', ARGV[7], 'UserAgent', ARGV[8],
  'CreatedAt', ARGV[9], 'LastActiveAt', ARGV[10], 'ExpiresAt', ARGV[11],
  'RevokedAt', ARGV[12], 'RevokedReason', ARGV[13], 'CacheSchema', ARGV[14],
  'CacheExpiresAt', ARGV[16], 'CacheMAC', ARGV[17])
if ARGV[5] == 'active' then
  redis.call('PEXPIREAT', KEYS[1], ARGV[15])
else
  redis.call('PEXPIRE', KEYS[1], ARGV[15])
end
return 1`;

/**
 * `model/auth_cache_integrity.go:10` `authCacheMAC`. The MAC binds the purpose
 * (`auth-cache-v1:`), the Redis key and the JSON of the entry, whose key order is
 * Go's struct field order. Sharing it here keeps the user hash and the session
 * snapshot signed identically.
 */
function authCacheMac(key: string, metadata: unknown): string {
  return generateHMACWithKey(
    Buffer.from(`auth-cache-v1:${cryptoSecret.value}`, 'utf8'),
    `${key}\u0000${marshal(metadata)}`,
  );
}

/** `model/user_session.go:126` `userSessionCacheKey`. */
function userSessionCacheKey(sid: string): string {
  const digest = generateHMACWithKey(Buffer.from(`user-session-cache-v1:${sessionSecret.value}`, 'utf8'), sid);
  return `auth:session:${digest}`;
}

/** Go `RedisHGetObj` leaves an unparsable number at its zero value: a miss. */
function integerOf(value: string | undefined): number | null {
  if (value === undefined || !/^-?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function macEqual(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'));
}

function quotaResult(raw: number): CacheQuotaResult {
  if (raw === 1) return 'ok';
  if (raw === 0) return 'insufficient';
  return 'miss';
}

function withoutSignature(base: UserBase): UserCacheEntry {
  return { ...base, cacheSchema: 0, cacheExpiresAt: 0, cacheMAC: '' };
}

function sameMetadata(left: UserCacheEntry, right: UserCacheEntry): boolean {
  return (
    left.group === right.group &&
    left.email === right.email &&
    left.status === right.status &&
    left.role === right.role &&
    left.username === right.username &&
    left.setting === right.setting &&
    left.authVersion === right.authVersion
  );
}

@Injectable()
export class UserCacheService implements AuthCachePort, SessionCachePort, OnModuleInit, OnModuleDestroy {
  private readonly env: ServerEnv;
  private redis: Redis | null = null;

  constructor(@Optional() env?: ServerEnv) {
    this.env = env ?? loadEnv();
    if (this.env.cache.redisConnString !== '') {
      this.redis = new Redis(this.env.cache.redisConnString, {
        lazyConnect: true,
        connectTimeout: 5000,
        // A half-open Redis must fail the auth request, never leave it waiting forever.
        commandTimeout: 5000,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
      this.redis.on('error', (error: Error) => {
        sysError(logText('Redis connection error: %s', error.name));
      });
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.redis !== null) {
      await this.redis.connect();
      await this.redis.ping();
    }
    // The model layer reaches Redis only through this registration; without it
    // every authorization read is the plain database projection.
    setAuthCachePort(this);
    setSessionCachePort(this);
  }

  async onModuleDestroy(): Promise<void> {
    setAuthCachePort(null);
    setSessionCachePort(null);
    this.redis?.disconnect();
    this.redis = null;
  }

  get enabled(): boolean {
    return this.redis !== null;
  }

  /** `model/user_cache.go:62` `getUserCacheKey`. */
  userCacheKey(userId: number): string {
    return `user:${userId}`;
  }

  /** `model/user_auth_cache.go:29` `getUserAuthFenceKey`. */
  private fenceKey(userId: number): string {
    return `auth:user:fence:{${this.userCacheKey(userId)}}`;
  }

  /** `model/user_auth_cache.go:33` `getUserAuthVersionKey`. */
  private versionKey(userId: number): string {
    return `auth:user:version:{${this.userCacheKey(userId)}}`;
  }

  /** `model/user_cache.go:66` `userCacheTTLSeconds`, `SYNC_FREQUENCY` with floor 60. */
  private ttlSeconds(): number {
    return this.env.cache.syncFrequency > 0 ? this.env.cache.syncFrequency : 60;
  }

  /**
   * `model/user_auth_cache.go:42` `userAuthFenceTTLSeconds`. A pending fence only
   * covers the window between publishing the next version and the transaction
   * reaching a decision, so it must outlive every user hash written before it
   * while still letting an automatically rolled back transaction heal itself.
   */
  private fenceTtlSeconds(): number {
    const ttl = this.ttlSeconds();
    return ttl + Math.max(ttl, 60);
  }

  /**
   * `model/auth_cache_integrity.go:11` `authCacheMAC`. The payload key order is
   * Go's struct field order, so a Node and a Go node sharing one Redis sign the
   * same snapshot identically.
   */
  private mac(entry: UserCacheEntry): string {
    return authCacheMac(this.userCacheKey(entry.id), {
      User: {
        id: entry.id,
        group: entry.group,
        email: entry.email,
        quota: 0,
        status: entry.status,
        role: entry.role,
        username: entry.username,
        setting: entry.setting,
      },
      AuthVersion: entry.authVersion,
      CacheSchema: entry.cacheSchema,
      CacheExpiresAt: entry.cacheExpiresAt,
    });
  }

  /** `model/user_cache.go:75` `invalidateUserCache`, the `AuthCachePort` half. */
  async invalidateUser(userId: number): Promise<void> {
    if (this.redis === null) return;
    await this.redis.del(this.userCacheKey(userId));
  }

  /**
   * `model/user_auth_cache.go:108` `getUserAuthVersionFloor`. A Redis failure is
   * reported instead of answering zero, because zero would accept the very
   * snapshot the fence exists to reject.
   */
  async versionFloor(userId: number): Promise<number> {
    if (this.redis === null) return 0;
    const values = await this.redis.mget(this.fenceKey(userId), this.versionKey(userId));
    let floor = 0;
    for (const value of values) {
      if (value === null) continue;
      const parsed = integerOf(value);
      if (parsed === null) throw new Error('invalid user auth version in Redis');
      if (parsed > floor) floor = parsed;
    }
    return floor;
  }

  /** `model/user_auth_cache.go:136` `SetUserAuthVersionFence`. */
  async fenceUserVersion(userId: number, authVersion: number): Promise<void> {
    if (this.redis === null) return;
    if (userId <= 0 || authVersion <= 0) throw new Error('invalid user auth fence');
    await this.redis.eval(
      USER_AUTH_FENCE_SCRIPT,
      1,
      this.fenceKey(userId),
      String(authVersion),
      String(this.fenceTtlSeconds()),
    );
  }

  /** `model/user_auth_cache.go:160` `publishCommittedUserAuthVersion`. */
  async publishCommittedVersion(userId: number, authVersion: number): Promise<void> {
    if (this.redis === null) return;
    if (userId <= 0 || authVersion <= 0) throw new Error('invalid committed user auth version');
    await this.redis.eval(
      COMMITTED_USER_AUTH_VERSION_SCRIPT,
      2,
      this.versionKey(userId),
      this.fenceKey(userId),
      String(authVersion),
    );
  }

  /**
   * `model/user_auth_cache.go:48` `writeUserCache`. `promote` is Go's implicit
   * behaviour — raise the durable floor and clear the pending fence — and is only
   * sound after the version it names has committed, which is why a read-driven
   * fill leaves it off.
   */
  async write(entry: UserCacheEntry, includeQuota: boolean, promote = false): Promise<void> {
    if (this.redis === null) return;
    if (entry.id <= 0) return;
    if (entry.authVersion <= 0) throw new Error('invalid user auth version');
    const ttl = this.ttlSeconds();
    const signed: UserCacheEntry = {
      ...entry,
      cacheSchema: USER_CACHE_SCHEMA_VERSION,
      cacheExpiresAt: Date.now() + ttl * 1000,
    };
    const result = await this.redis.eval(
      USER_CACHE_WRITE_SCRIPT,
      3,
      this.userCacheKey(signed.id),
      this.fenceKey(signed.id),
      this.versionKey(signed.id),
      String(signed.authVersion),
      String(signed.id),
      signed.group,
      signed.email,
      String(signed.status),
      String(signed.role),
      signed.username,
      signed.setting,
      String(signed.cacheSchema),
      includeQuota ? '1' : '0',
      String(signed.quota),
      String(ttl),
      String(signed.cacheExpiresAt),
      this.mac(signed),
      promote ? '1' : '0',
    );
    if (Number(result) === 0) throw new UserAuthCachePendingError();
  }

  /** `model/user_cache.go:82` `populateUserCache`, the quota-carrying fill. */
  async populate(executor: Prisma.TransactionClient, userId: number): Promise<void> {
    if (this.redis === null) return;
    await this.write(withoutSignature(await readUserBaseFromDb(executor, userId)), true);
  }

  /** `model/user_cache.go:92` `updateUserCache`, metadata only. */
  async updateMetadata(executor: Prisma.TransactionClient, userId: number): Promise<void> {
    if (this.redis === null) return;
    await this.write(withoutSignature(await readUserBaseFromDb(executor, userId)), false);
  }

  /** `model/user_cache.go:129` `cacheGetUserBase`; null means read the database. */
  async cacheRead(userId: number): Promise<UserCacheEntry | null> {
    if (this.redis === null) return null;
    let fields: Record<string, string>;
    try {
      fields = await this.redis.hgetall(this.userCacheKey(userId));
    } catch (error: unknown) {
      this.logUnavailable(error);
      return null;
    }
    if (Object.keys(fields).length === 0) return null;
    const status = integerOf(fields['Status']);
    const role = integerOf(fields['Role']);
    const authVersion = integerOf(fields['AuthVersion']);
    const cacheExpiresAt = integerOf(fields['CacheExpiresAt']);
    if (
      integerOf(fields['Id']) !== userId ||
      status === null ||
      role === null ||
      authVersion === null ||
      authVersion <= 0 ||
      integerOf(fields['CacheSchema']) !== USER_CACHE_SCHEMA_VERSION ||
      cacheExpiresAt === null
    ) {
      return null;
    }
    const entry: UserCacheEntry = {
      id: userId,
      group: fields['Group'] ?? '',
      email: fields['Email'] ?? '',
      quota: integerOf(fields['Quota']) ?? 0,
      status,
      role,
      username: fields['Username'] ?? '',
      setting: fields['Setting'] ?? '',
      authVersion,
      cacheSchema: USER_CACHE_SCHEMA_VERSION,
      cacheExpiresAt,
      cacheMAC: fields['CacheMAC'] ?? '',
    };
    if (entry.cacheExpiresAt <= Date.now() || !macEqual(this.mac(entry), entry.cacheMAC)) return null;
    let floor = 0;
    try {
      floor = await this.versionFloor(userId);
    } catch (error: unknown) {
      this.logUnavailable(error);
      return null;
    }
    if (floor > authVersion) throw new UserAuthCachePendingError();
    return entry;
  }

  /**
   * `model/user_cache.go:100` `GetUserCache`, the `AuthCachePort` half. A miss or
   * a Redis read failure falls back to the shared database; a database snapshot
   * below the version floor is the one exception, because accepting it would
   * re-authorize a user while a restrictive update is still pending.
   */
  async readUser(executor: Prisma.TransactionClient, userId: number): Promise<UserBase> {
    if (this.redis === null) return readUserBaseFromDb(executor, userId);
    const cache = await this.cacheRead(userId);
    if (cache !== null) return UserCacheService.toBaseUser(cache);
    const base = await readUserBaseFromDb(executor, userId);
    const floor = await this.versionFloor(userId);
    if (floor > base.authVersion) throw new UserAuthCachePendingError();
    try {
      await this.populate(executor, userId);
    } catch (error: unknown) {
      if (error instanceof UserAuthCachePendingError) throw error;
      if (error instanceof Error && error.message === 'invalid user auth version') throw error;
      this.logUnavailable(error);
    }
    return base;
  }

  /**
   * `model/user_cache.go:159` `cacheIncrUserQuota`, and the reason every wallet
   * mutation must call it: Node writes `users.quota` straight to the database
   * rather than buffering deltas, so a cached hash that no one adjusts would
   * report a balance up to `SYNC_FREQUENCY` old. A guarded miss is harmless — the
   * next read hydrates from the database, where the committed balance lives.
   */
  async incrQuota(userId: number, delta: number): Promise<CacheQuotaResult> {
    if (this.redis === null) return 'miss';
    const result = await this.redis.eval(
      USER_QUOTA_DELTA_SCRIPT,
      1,
      this.userCacheKey(userId),
      String(delta),
      String(userId),
      String(USER_CACHE_SCHEMA_VERSION),
    );
    return quotaResult(Number(result));
  }

  /**
   * `model/user_cache.go:174` `syncCreditUserQuotaCache`, for both directions of a
   * committed wallet delta. Failure is logged, not raised: the database already
   * holds the truth, and a cache this call could not update is refreshed by the
   * next read.
   */
  async syncQuota(userId: number, delta: number, operation: string): Promise<void> {
    if (delta === 0) return;
    try {
      await this.incrQuota(userId, delta);
    } catch (error: unknown) {
      sysLog(
        logText(
          'failed to sync %s credit to user quota cache: %s',
          operation,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }

  /**
   * `model/user_auth_cache.go:233` `PublishUserAuthCache`, the `AuthCachePort`
   * half: refresh metadata from the database without overwriting a live quota,
   * which the atomic delta paths own. A group or profile update keeps the same
   * authentication version, so re-read after publishing lets a delayed refresh
   * repair metadata it replaced. This is the one writer allowed to promote the
   * version floor, because by the time a caller publishes, that version has
   * committed and the fence it raised can retire.
   */
  async publishUser(executor: Prisma.TransactionClient, userId: number): Promise<void> {
    if (this.redis === null) return;
    if (userId <= 0) throw new Error('invalid user id');
    let authoritative = withoutSignature(await readUserBaseFromDb(executor, userId));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.write(authoritative, false, true);
      const verified = withoutSignature(await readUserBaseFromDb(executor, userId));
      if (sameMetadata(authoritative, verified)) return;
      authoritative = verified;
    }
    await this.write(authoritative, false, true);
    throw new Error('user metadata changed repeatedly during cache refresh');
  }

  /** `model/user_session.go:131` `userSessionCacheDeadline`, captured before a read. */
  deadlineMs(): number {
    return Date.now() + this.ttlSeconds() * 1000;
  }

  /** `model/user_session.go:274` `authCacheMAC` over the session entry. */
  private sessionMac(entry: SessionCacheEntry, cacheExpiresAt: number): string {
    return authCacheMac(userSessionCacheKey(entry.sid), {
      SID: entry.sid,
      UserID: entry.userId,
      Version: entry.version,
      UserAuthVersion: entry.userAuthVersion,
      Status: entry.status,
      LoginMethod: entry.loginMethod,
      IP: entry.ip,
      UserAgent: entry.userAgent,
      CreatedAt: entry.createdAt,
      LastActiveAt: entry.lastActiveAt,
      ExpiresAt: entry.expiresAt,
      RevokedAt: entry.revokedAt,
      RevokedReason: entry.revokedReason,
      CacheSchema: USER_SESSION_CACHE_SCHEMA,
      CacheExpiresAt: cacheExpiresAt,
    });
  }

  /**
   * `model/user_session.go:266` `getUserSessionCache`. A deny tombstone is
   * authoritative and reported as `inactive`; every integrity or Redis failure is
   * a miss, so the caller reads the database. Neither path falls back from a deny.
   */
  async readSession(sid: string): Promise<SessionCacheRead> {
    if (this.redis === null) return { kind: 'miss' };
    let fields: Record<string, string>;
    try {
      fields = await this.redis.hgetall(userSessionCacheKey(sid));
    } catch (error: unknown) {
      this.logSessionUnavailable(error);
      return { kind: 'miss' };
    }
    if (Object.keys(fields).length === 0) return { kind: 'miss' };
    const userId = integerOf(fields['UserID']);
    const version = integerOf(fields['Version']);
    const userAuthVersion = integerOf(fields['UserAuthVersion']);
    const cacheExpiresAt = integerOf(fields['CacheExpiresAt']);
    if (
      integerOf(fields['CacheSchema']) !== USER_SESSION_CACHE_SCHEMA ||
      fields['SID'] !== sid ||
      userId === null ||
      userId <= 0 ||
      version === null ||
      version <= 0 ||
      userAuthVersion === null ||
      userAuthVersion <= 0 ||
      cacheExpiresAt === null
    ) {
      return { kind: 'miss' };
    }
    const entry: SessionCacheEntry = {
      sid,
      userId,
      version,
      userAuthVersion,
      status: fields['Status'] ?? '',
      loginMethod: fields['LoginMethod'] ?? '',
      ip: fields['IP'] ?? '',
      userAgent: fields['UserAgent'] ?? '',
      createdAt: integerOf(fields['CreatedAt']) ?? 0,
      lastActiveAt: integerOf(fields['LastActiveAt']) ?? 0,
      expiresAt: integerOf(fields['ExpiresAt']) ?? 0,
      revokedAt: integerOf(fields['RevokedAt']) ?? 0,
      revokedReason: fields['RevokedReason'] ?? '',
    };
    const expected = this.sessionMac(entry, cacheExpiresAt);
    if (cacheExpiresAt <= Date.now() || !macEqual(expected, fields['CacheMAC'] ?? '')) {
      return { kind: 'miss' };
    }
    const now = Math.floor(Date.now() / 1000);
    if (entry.status !== 'active' || entry.revokedAt !== 0 || entry.expiresAt <= now) {
      return { kind: 'inactive' };
    }
    return { kind: 'hit', entry };
  }

  /**
   * `model/user_session.go:290` `writeUserSessionCache`. An active snapshot needs
   * the deadline captured before the authoritative read (`stale` when it has
   * already passed); a deny snapshot ignores it and gets a relative TTL. The
   * script refuses to let an active snapshot overwrite a tombstone or lower the
   * session version, which is the fence a revoke relies on.
   */
  async writeActiveSession(entry: SessionCacheEntry, deadlineMs: number): Promise<SessionCacheWrite> {
    if (this.redis === null) return 'ok';
    const now = Date.now();
    const sessionExpiresAt = entry.expiresAt * 1000;
    const sessionTtl = sessionExpiresAt - now;
    let redisExpiration: number;
    let cacheExpiresAt: number;
    if (entry.status === 'active') {
      const cacheTtl = deadlineMs - now;
      if (cacheTtl <= 0) return 'stale';
      if (sessionTtl <= 0) return 'inactive';
      cacheExpiresAt = Math.min(deadlineMs, sessionExpiresAt);
      if (cacheExpiresAt - now < 1) return 'stale';
      redisExpiration = cacheExpiresAt;
    } else {
      const ttl = sessionTtl > 0 && sessionTtl < this.ttlSeconds() * 1000 ? sessionTtl : this.ttlSeconds() * 1000;
      const bounded = ttl > 0 ? ttl : 1000;
      redisExpiration = bounded;
      cacheExpiresAt = now + redisExpiration;
    }
    const mac = this.sessionMac(entry, cacheExpiresAt);
    const result = await this.redis.eval(
      USER_SESSION_WRITE_SCRIPT,
      1,
      userSessionCacheKey(entry.sid),
      entry.sid,
      String(entry.userId),
      String(entry.version),
      String(entry.userAuthVersion),
      entry.status,
      entry.loginMethod,
      entry.ip,
      entry.userAgent,
      String(entry.createdAt),
      String(entry.lastActiveAt),
      String(entry.expiresAt),
      String(entry.revokedAt),
      entry.revokedReason,
      String(USER_SESSION_CACHE_SCHEMA),
      String(redisExpiration),
      String(cacheExpiresAt),
      mac,
    );
    if (Number(result) === 0) return 'inactive';
    if (entry.status === 'active') {
      const completedAt = Date.now();
      if (completedAt >= deadlineMs) return 'stale';
      if (completedAt >= sessionExpiresAt) return 'inactive';
    }
    return 'ok';
  }

  /** `model/user_session.go:406` `writeUserSessionDenyFence`, a relative TTL. */
  async writeDenySession(
    entry: SessionCacheEntry,
    status: string,
    nowSeconds: number,
    reason: string,
  ): Promise<void> {
    if (this.redis === null) return;
    await this.writeActiveSession(
      { ...entry, status, revokedAt: nowSeconds, revokedReason: reason },
      0,
    );
  }

  private logSessionUnavailable(error: unknown): void {
    sysLog(
      logText('user session cache unavailable: %s', error instanceof Error ? error.message : String(error)),
    );
  }

  /** `model/user_cache.go:41` `UserBase.WriteContext` reads these fields. */
  static toBaseUser(entry: UserCacheEntry): UserBase {
    return {
      id: entry.id,
      group: entry.group,
      email: entry.email,
      quota: entry.quota,
      status: entry.status,
      role: entry.role,
      username: entry.username,
      setting: entry.setting,
      authVersion: entry.authVersion,
    };
  }

  private logUnavailable(error: unknown): void {
    sysLog(logText('user auth cache unavailable: %s', error instanceof Error ? error.message : String(error)));
  }
}
