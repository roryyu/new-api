/**
 * The seam between `model/user_session.ts` and the Redis session cache, the twin
 * of `auth-cache-port.ts` for the cache half.
 *
 * The cache entry stores only the fields a session check reads. Refresh digests
 * are deliberately absent, exactly as in the original implementation's `userSessionCacheEntry`: a cache
 * snapshot can authorize an access JWT, but rotation and logout always go back to
 * the database row that owns the digests.
 *
 * With no registration — `RedisEnabled` false, or a unit test — every read is the
 * plain database path, which is the original implementation's untuned branch.
 */

/** The subset of a session row a cache snapshot carries (`userSessionCacheEntry`). */
export interface SessionCacheEntry {
  sid: string;
  userId: number;
  version: number;
  userAuthVersion: number;
  status: string;
  loginMethod: string;
  ip: string;
  userAgent: string;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  revokedAt: number;
  revokedReason: string;
}

/**
 * A cache read either hits, proves the session inactive (a deny tombstone, which
 * must not fall back to the database), or misses (`miss`/any Redis failure).
 */
export type SessionCacheRead =
  | { kind: 'hit'; entry: SessionCacheEntry }
  | { kind: 'inactive' }
  | { kind: 'miss' };

/**
 * `writeUserSessionCache`'s outcome for an active snapshot: `stale` is the original implementation's
 * `errUserSessionCacheObservationStale` (the captured deadline already passed;
 * the caller confirms against the database), `inactive` is the tombstone winning
 * the race.
 */
export type SessionCacheWrite = 'ok' | 'stale' | 'inactive';

export interface SessionCachePort {
  /** Deadline captured immediately before the authoritative database read. */
  deadlineMs(): number;

  /** `getUserSessionCache`: validate the snapshot, never fall back on a deny. */
  readSession(sid: string): Promise<SessionCacheRead>;

  /** `writeUserSessionCache` for an active snapshot. */
  writeActiveSession(entry: SessionCacheEntry, deadlineMs: number): Promise<SessionCacheWrite>;

  /** `writeUserSessionDenyFence`: publish `revoking`/`revoked` ahead of the commit. */
  writeDenySession(entry: SessionCacheEntry, status: string, nowSeconds: number, reason: string): Promise<void>;
}

let port: SessionCachePort | null = null;

export function setSessionCachePort(candidate: SessionCachePort | null): void {
  port = candidate;
}

export function sessionCachePort(): SessionCachePort | null {
  return port;
}
