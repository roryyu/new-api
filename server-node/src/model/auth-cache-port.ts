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
 * The seam between the persistence layer and the Redis authentication cache.
 *
 * In Go the cache lives in the same `model` package as the queries, so
 * `GetUserCache` and `IncrementUserAuthVersionWithTx` reach Redis directly. In
 * Node the cache needs a connection, configuration and a lifecycle, which makes
 * it a service, and a service cannot be imported by `model/` without inverting
 * the dependency. This module holds the one direction that has to cross: the
 * cache publishes itself here at startup, and the model layer calls whatever it
 * finds. With no registration — a process that never started the cache, or a
 * unit test — every model function keeps reading the database, which is the
 * behaviour of Go when `common.RedisEnabled` is false.
 */

import type { Prisma } from '../../generated/sqlite';

import type { UserBase } from './user';

/**
 * `model/user_cache.go:100` `GetUserCache` plus the two fences of
 * `model/user_auth_cache.go`. Implementations must fail closed: a snapshot
 * older than the published version floor is an error, never a fallback.
 */
export interface AuthCachePort {
  /** Authorize from the cache when it is trustworthy, otherwise from the database. */
  readUser(executor: Prisma.TransactionClient, userId: number): Promise<UserBase>;

  /** `model/user_auth_cache.go:136` `SetUserAuthVersionFence`, before a restrictive write commits. */
  fenceUserVersion(userId: number, authVersion: number): Promise<void>;

  /** `model/user_auth_cache.go:233` `PublishUserAuthCache`, after a committed metadata change. */
  publishUser(executor: Prisma.TransactionClient, userId: number): Promise<void>;

  /** `model/user_cache.go:75` `invalidateUserCache`, when no readable snapshot may survive. */
  invalidateUser(userId: number): Promise<void>;

  /** `model/user_auth_cache.go:160` `publishCommittedUserAuthVersion`, for a row no longer readable. */
  publishCommittedVersion(userId: number, authVersion: number): Promise<void>;

  /** `model/user_cache.go:174` `cacheApplyUserQuotaDelta`, the atomic cached-balance delta. */
  incrQuota(userId: number, delta: number): Promise<unknown>;
}

let port: AuthCachePort | null = null;

export function setAuthCachePort(candidate: AuthCachePort | null): void {
  port = candidate;
}

export function authCachePort(): AuthCachePort | null {
  return port;
}

/**
 * `model/user_auth_cache.go:233` `PublishUserAuthCache`, spelled the way the Go
 * call sites are. A process without a registered cache has nothing to publish:
 * the database is the only authority there, exactly as when Redis is disabled.
 */
export async function publishUserCache(
  executor: Prisma.TransactionClient,
  userId: number,
): Promise<void> {
  await authCachePort()?.publishUser(executor, userId);
}

/** `model/user_auth_cache.go:160` `publishCommittedUserAuthVersion`. */
export async function publishCommittedUserAuthVersion(
  userId: number,
  authVersion: number,
): Promise<void> {
  await authCachePort()?.publishCommittedVersion(userId, authVersion);
}

/** `model/user_cache.go:75` `invalidateUserCache`. */
export async function invalidateUserCache(userId: number): Promise<void> {
  await authCachePort()?.invalidateUser(userId);
}
