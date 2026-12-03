/**
 * `src/model/user-session.ts` against real databases.
 *
 * The properties worth an integration run are the ones a unit test cannot
 * establish, because they are database behaviour that the port inherits from the
 * gateway it replaces:
 *
 * - Rotation is a compare-and-swap on the stored digest, so two tabs refreshing
 *   at once produce exactly one winner; the losing replay receives the rotated
 *   row as a bounded race rather than credentials or a revocation.
 * - Only a digest the row recognises can burn the session. An unknown secret is
 *   refused while the victim stays active, which is what stops a guessing
 *   attacker from logging anyone out by guessing.
 * - A recognised previous digest is a race through its grace window; only
 *   replay after that window revokes the row with `refresh_reuse`.
 * - Row locking and the soft states (`status`, `revoked_at`, `expires_at`) are
 *   checked together on every path, and a missing row is a different answer from
 *   a dead one.
 *
 * SQLite runs always. PostgreSQL runs when `TEST_PG_ADMIN_DSN` is set, which is
 * where the locking reads and the concurrent UPDATE are exercised for real.
 * MySQL is not reachable from this run and is recorded as unverified.
 *
 * Every case scopes its assertions to its own `user_id`, because the engines
 * share one table across the whole suite.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Prisma } from '../generated/sqlite';

import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import type { DatabaseEngine } from '../src/db/dsn';
import { USER_STATUS_ENABLED } from '../src/common/constants';
import {
  USER_SESSION_STATUS_ACTIVE,
  USER_SESSION_STATUS_REVOKED,
  UserSessionInactiveError,
  UserSessionInvalidError,
  UserSessionNotFoundError,
  UserSessionRefreshInvalidError,
  UserSessionRefreshRaceError,
  UserSessionRefreshReuseError,
  type UserSessionRunner,
  advanceUserSessionAuthVersion,
  countActiveUserSessions,
  countUserSessionsCreatedSince,
  createUserSession,
  deleteExpiredUserSessions,
  deleteOldRevokedUserSessions,
  getUserSessionBySID,
  getUserSessionCached,
  listActiveUserSessions,
  revokeAllUserSessions,
  revokeOtherUserSessions,
  revokeUserSession,
  revokeUserSessionByRefreshHash,
  rotateUserSessionRefresh,
  validateAuthSessionWithTx,
} from '../src/model/user-session';

const root = path.resolve(__dirname, '..');
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';

/** The 64-hex shape a refresh digest has; the store only ever compares them. */
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);

const GRACE_MS = 30_000;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** A user row, for the paths that read `auth_version` or the account status. */
const EMPTY_USER = {
  username: 'placeholder',
  password: 'x',
  display_name: '',
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  aff_code: '',
  linux_do_id: '',
  setting: '',
  remark: '',
  stripe_customer: '',
  created_at: 1,
};

/**
 * A user row. `aff_code` carries a unique index, so every seeded user needs its
 * own value rather than the empty string the original fixture uses for one user. It
 * is exactly the column width (`varchar(32)`, what the gateway's
 * `GenerateRandomCharsKey(32)` produces): SQLite stores a longer string without
 * complaint and PostgreSQL rejects it, so only a right-sized code runs on both.
 */
function seedUser(username: string, overrides: Partial<Prisma.UserUncheckedCreateInput> = {}): Prisma.UserUncheckedCreateInput {
  return { ...EMPTY_USER, aff_code: randomBytes(16).toString('hex'), ...overrides, username };
}

/**
 * A row written straight to the table, for the states the issuing path refuses
 * to create: revoked, expired, or holding a previous digest.
 */
function seedSession(overrides: Partial<Prisma.UserSessionCreateManyInput>): Prisma.UserSessionCreateManyInput {
  const now = nowSeconds();
  return {
    sid: randomUUID(),
    user_id: 1,
    user_auth_version: 3,
    status: USER_SESSION_STATUS_ACTIVE,
    refresh_hash: DIGEST_A,
    login_method: 'password',
    created_at: now - 60,
    last_active_at: now - 60,
    expires_at: now + 3600,
    ...overrides,
  };
}

/** The arguments every rotation of one session shares. */
interface Store {
  runner: UserSessionRunner;
  engine: DatabaseEngine;
}

function describeUserSessions(label: string, getStore: () => Store): void {
  describe(`the user session store on ${label}`, () => {
    it('refuses a session that cannot be issued', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const live = { userId: 9001, userAuthVersion: 1, refreshHash: DIGEST_A, loginMethod: 'password', expiresAt: now + 60 };
      const cases = [
        { ...live, sid: '' },
        { ...live, sid: 'x', userId: 0 },
        { ...live, sid: 'x', userAuthVersion: 0 },
        { ...live, sid: 'x', refreshHash: '' },
        { ...live, sid: 'x', expiresAt: now - 1 },
        { ...live, sid: 'x', status: USER_SESSION_STATUS_REVOKED },
        { ...live, sid: 'x', revokedAt: now },
      ];
      for (const input of cases) {
        await expect(createUserSession(runner, input)).rejects.toBeInstanceOf(UserSessionInvalidError);
      }
      expect(await runner.userSession.count({ where: { user_id: 9001 } })).toBe(0);
    });

    it('defaults the fields the original defaults', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const sid = randomUUID();
      const created = await createUserSession(runner, {
        sid,
        userId: 9002,
        userAuthVersion: 4,
        refreshHash: DIGEST_A,
        loginMethod: 'passkey',
        expiresAt: now + 600,
        previousRefreshHash: '   ',
      });
      expect(created).toMatchObject({
        sid,
        userId: 9002,
        version: 1,
        userAuthVersion: 4,
        status: USER_SESSION_STATUS_ACTIVE,
        refreshHash: DIGEST_A,
        // A blank previous digest is stored trimmed, so every comparison of it
        // against `''` means "there is none", on all three engines.
        previousRefreshHash: '',
        previousValidUntil: 0,
        revokedAt: 0,
        revokedReason: '',
        ip: '',
        userAgent: '',
      });
      expect(created.createdAt).toBeGreaterThanOrEqual(now);
      expect(created.lastActiveAt).toBe(created.createdAt);
    });

    it('separates a missing row from a dead one', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      await expect(getUserSessionBySID(runner, '')).rejects.toBeInstanceOf(UserSessionInvalidError);
      await expect(getUserSessionBySID(runner, randomUUID())).rejects.toBeInstanceOf(UserSessionNotFoundError);
      await expect(getUserSessionCached(runner, randomUUID())).rejects.toBeInstanceOf(UserSessionNotFoundError);

      const expired = seedSession({ user_id: 9003, expires_at: now - 1 });
      const revoked = seedSession({
        user_id: 9003,
        status: USER_SESSION_STATUS_REVOKED,
        revoked_at: now - 10,
        revoked_reason: 'logout',
      });
      await runner.userSession.createMany({ data: [expired, revoked] });
      // Both are alive rows and dead sessions: the store says inactive, not absent.
      for (const row of [expired, revoked]) {
        await expect(getUserSessionCached(runner, row.sid!)).rejects.toBeInstanceOf(UserSessionInactiveError);
        await expect(getUserSessionBySID(runner, row.sid!)).resolves.toMatchObject({ status: row.status });
      }
    });

    it('counts what is live and what was ever issued', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      await runner.userSession.createMany({
        data: [
          seedSession({ user_id: 9004, created_at: now - 100 }),
          seedSession({ user_id: 9004, created_at: now - 90, expires_at: now - 1 }),
          seedSession({
            user_id: 9004,
            created_at: now - 80,
            status: USER_SESSION_STATUS_REVOKED,
            revoked_at: now - 1,
          }),
        ],
      });
      await expect(countActiveUserSessions(runner, 9004, now)).resolves.toBe(1);
      // The issuance limit counts rows that are already dead: a burst of
      // login-then-logout is exactly the traffic the limit exists for.
      await expect(countUserSessionsCreatedSince(runner, 9004, now - 120)).resolves.toBe(3);
      await expect(countUserSessionsCreatedSince(runner, 0, now - 120)).resolves.toBeGreaterThanOrEqual(3);
      await expect(countActiveUserSessions(runner, 0)).rejects.toBeInstanceOf(UserSessionInvalidError);
      await expect(countUserSessionsCreatedSince(runner, 9004, 0)).rejects.toBeInstanceOf(UserSessionInvalidError);
      await expect(countUserSessionsCreatedSince(runner, -1, now)).rejects.toBeInstanceOf(UserSessionInvalidError);
    });

    it('rotates only for the digest the row holds', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const sid = randomUUID();
      await runner.userSession.createMany({ data: [seedSession({ user_id: 9005, sid, last_active_at: now - 500 })] });

      const rotated = await rotateUserSessionRefresh(runner, 9005, sid, DIGEST_A, DIGEST_B, now, GRACE_MS);
      expect(rotated).toMatchObject({
        sid,
        refreshHash: DIGEST_B,
        previousRefreshHash: DIGEST_A,
        previousValidUntil: now + 30,
        lastActiveAt: now,
      });
      const row = await runner.userSession.findUnique({ where: { sid } });
      expect(row).toMatchObject({
        refresh_hash: DIGEST_B,
        previous_refresh_hash: DIGEST_A,
        previous_valid_until: BigInt(now + 30),
        status: USER_SESSION_STATUS_ACTIVE,
      });

      // A caller that presents the digest it is about to store has no session.
      await expect(rotateUserSessionRefresh(runner, 9005, sid, DIGEST_B, DIGEST_B, now, GRACE_MS)).rejects.toBeInstanceOf(
        UserSessionInvalidError,
      );
      // An unrecognised secret is refused without touching the victim's row, so
      // guessing at digests cannot log anybody out.
      await expect(rotateUserSessionRefresh(runner, 9005, sid, DIGEST_C, DIGEST_A, now, GRACE_MS)).rejects.toBeInstanceOf(
        UserSessionRefreshInvalidError,
      );
      await expect(runner.userSession.findUnique({ where: { sid } })).resolves.toMatchObject({
        refresh_hash: DIGEST_B,
        status: USER_SESSION_STATUS_ACTIVE,
        revoked_at: 0n,
      });
      // Another user's session id is not a session this caller can rotate, and
      // The gateway reports that as a row that does not exist rather than as inactive.
      await expect(rotateUserSessionRefresh(runner, 9006, sid, DIGEST_B, DIGEST_C, now, GRACE_MS)).rejects.toBeInstanceOf(
        UserSessionNotFoundError,
      );
      await expect(rotateUserSessionRefresh(runner, 9005, randomUUID(), DIGEST_B, DIGEST_C, now, GRACE_MS)).rejects.toBeInstanceOf(
        UserSessionNotFoundError,
      );
    });

    it('reports a previous digest as a race through the inclusive grace boundary', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const sessions = [
        seedSession({
          user_id: 9007,
          refresh_hash: DIGEST_B,
          previous_refresh_hash: DIGEST_A,
          previous_valid_until: now + 30,
        }),
        seedSession({
          user_id: 9008,
          refresh_hash: DIGEST_B,
          previous_refresh_hash: DIGEST_A,
          previous_valid_until: now,
        }),
      ];
      await runner.userSession.createMany({ data: sessions });
      for (const session of sessions) {
        const error = await rotateUserSessionRefresh(
          runner,
          session.user_id,
          session.sid!,
          DIGEST_A,
          DIGEST_C,
          now,
          GRACE_MS,
        ).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(UserSessionRefreshRaceError);
        expect(error).toMatchObject({
          session: {
            sid: session.sid,
            refreshHash: DIGEST_B,
            previousRefreshHash: DIGEST_A,
            previousValidUntil: Number(session.previous_valid_until),
          },
        });
        await expect(runner.userSession.findUnique({ where: { sid: session.sid! } })).resolves.toMatchObject({
          refresh_hash: DIGEST_B,
          status: USER_SESSION_STATUS_ACTIVE,
          revoked_at: 0n,
        });
      }
    });

    it('revokes the family only after the previous digest grace window closes', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const session = seedSession({
        user_id: 9008,
        refresh_hash: DIGEST_B,
        previous_refresh_hash: DIGEST_A,
        previous_valid_until: now - 1,
      });
      await runner.userSession.create({ data: session });
      await expect(
        rotateUserSessionRefresh(runner, session.user_id, session.sid!, DIGEST_A, DIGEST_C, now, GRACE_MS),
      ).rejects.toBeInstanceOf(UserSessionRefreshReuseError);
      await expect(runner.userSession.findUnique({ where: { sid: session.sid! } })).resolves.toMatchObject({
        status: USER_SESSION_STATUS_REVOKED,
        revoked_at: BigInt(now),
        revoked_reason: 'refresh_reuse',
      });
    });

    it('gives one concurrent refresh a winner and reports the losing race', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const sid = randomUUID();
      await runner.userSession.createMany({ data: [seedSession({ user_id: 9009, sid })] });

      const outcomes = await Promise.allSettled([
        rotateUserSessionRefresh(runner, 9009, sid, DIGEST_A, DIGEST_B, now, GRACE_MS),
        rotateUserSessionRefresh(runner, 9009, sid, DIGEST_A, DIGEST_C, now, GRACE_MS),
      ]);
      const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
      const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(UserSessionRefreshRaceError);
      const row = await runner.userSession.findUnique({ where: { sid } });
      expect(row?.previous_refresh_hash).toBe(DIGEST_A);
      expect(row?.status).toBe(USER_SESSION_STATUS_ACTIVE);
      expect(row?.revoked_reason).toBeNull();
      expect((rejected[0] as PromiseRejectedResult).reason.session.refreshHash).toBe(row?.refresh_hash);
    });

    it('revokes by the current or the in-window previous digest, and by nothing else', async () => {
      const { runner, engine } = getStore();
      const now = nowSeconds();
      const live = seedSession({ user_id: 9010 });
      const grace = seedSession({
        user_id: 9010,
        refresh_hash: DIGEST_B,
        previous_refresh_hash: DIGEST_A,
        previous_valid_until: now + 30,
      });
      const past = seedSession({
        user_id: 9010,
        refresh_hash: DIGEST_B,
        previous_refresh_hash: DIGEST_A,
        previous_valid_until: now - 1,
      });
      await runner.userSession.createMany({ data: [live, grace, past] });

      // A digest that is not the row's own is not a logout credential.
      await expect(revokeUserSessionByRefreshHash(runner, engine, live.sid!, DIGEST_C, 'logout')).resolves.toBe(false);
      await expect(runner.userSession.findUnique({ where: { sid: live.sid! } })).resolves.toMatchObject({
        status: USER_SESSION_STATUS_ACTIVE,
      });
      const revocationStartedAt = nowSeconds();
      await expect(revokeUserSessionByRefreshHash(runner, engine, past.sid!, DIGEST_A, 'logout')).resolves.toBe(false);
      await expect(revokeUserSessionByRefreshHash(runner, engine, past.sid!, DIGEST_B, 'logout')).resolves.toBe(true);
      await expect(revokeUserSessionByRefreshHash(runner, engine, grace.sid!, DIGEST_A, 'logout')).resolves.toBe(true);
      const revocationFinishedAt = nowSeconds();
      const revoked = await runner.userSession.findUnique({ where: { sid: grace.sid! } });
      expect(revoked).toMatchObject({
        status: USER_SESSION_STATUS_REVOKED,
        revoked_reason: 'logout',
      });
      expect(revoked?.revoked_at).toBeGreaterThanOrEqual(BigInt(revocationStartedAt));
      expect(revoked?.revoked_at).toBeLessThanOrEqual(BigInt(revocationFinishedAt));
      await expect(revokeUserSessionByRefreshHash(runner, engine, '', DIGEST_A, 'logout')).rejects.toBeInstanceOf(
        UserSessionInvalidError,
      );
      await expect(revokeUserSessionByRefreshHash(runner, engine, live.sid!, '', 'logout')).rejects.toBeInstanceOf(
        UserSessionInvalidError,
      );
    });

    it('revokes a live session once, to whoever holds the access token', async () => {
      const { runner, engine } = getStore();
      const now = nowSeconds();
      const live = seedSession({ user_id: 9011 });
      const expired = seedSession({ user_id: 9011, expires_at: now - 1 });
      await runner.userSession.createMany({ data: [live, expired] });

      const revocationStartedAt = nowSeconds();
      await expect(revokeUserSession(runner, engine, 9011, live.sid!, 'logout')).resolves.toBe(true);
      const revocationFinishedAt = nowSeconds();
      const revoked = await runner.userSession.findUnique({ where: { sid: live.sid! } });
      expect(revoked).toMatchObject({
        status: USER_SESSION_STATUS_REVOKED,
        revoked_reason: 'logout',
      });
      expect(revoked?.revoked_at).toBeGreaterThanOrEqual(BigInt(revocationStartedAt));
      expect(revoked?.revoked_at).toBeLessThanOrEqual(BigInt(revocationFinishedAt));
      // Already gone is success, not an error, and a second call changes nothing.
      await expect(revokeUserSession(runner, engine, 9011, live.sid!, 'logout')).resolves.toBe(false);
      await expect(revokeUserSession(runner, engine, 9011, expired.sid!, 'logout')).resolves.toBe(false);
      // Another user's session id is not a way to log that user out.
      await expect(revokeUserSession(runner, engine, 9012, expired.sid!, 'logout')).resolves.toBe(false);
      await expect(revokeUserSession(runner, engine, 0, live.sid!, 'logout')).rejects.toBeInstanceOf(
        UserSessionInvalidError,
      );
    });

    it('advances one session across a security-version change', async () => {
      const { runner, engine } = getStore();
      const now = nowSeconds();
      const sid = randomUUID();
      await runner.userSession.createMany({ data: [seedSession({ user_id: 9013, sid, version: 7 })] });

      const advanced = await advanceUserSessionAuthVersion(runner, engine, 9013, sid, 7, 3, 4);
      expect(advanced).toMatchObject({
        sid,
        version: 8,
        userAuthVersion: 4,
        lastActiveAt: now,
        status: USER_SESSION_STATUS_ACTIVE,
      });
      await expect(runner.userSession.findUnique({ where: { sid } })).resolves.toMatchObject({
        version: 8n,
        user_auth_version: 4n,
      });
      // The identity that was replaced is now the stale one: presenting it again
      // is exactly what an old access token does.
      await expect(advanceUserSessionAuthVersion(runner, engine, 9013, sid, 7, 4, 5)).rejects.toBeInstanceOf(
        UserSessionInactiveError,
      );
      await expect(advanceUserSessionAuthVersion(runner, engine, 9013, sid, 8, 4, 4)).rejects.toBeInstanceOf(
        UserSessionInvalidError,
      );
      await expect(advanceUserSessionAuthVersion(runner, engine, 9013, sid, 8, 4, 5)).resolves.toMatchObject({
        version: 9,
        userAuthVersion: 5,
      });
    });

    it('revokes the others, then all of them', async () => {
      const { runner, engine } = getStore();
      const now = nowSeconds();
      const current = seedSession({ user_id: 9014 });
      const others = [seedSession({ user_id: 9014, sid: randomUUID() }), seedSession({ user_id: 9014, sid: randomUUID() })];
      const dead = seedSession({ user_id: 9014, status: USER_SESSION_STATUS_REVOKED, revoked_at: now - 5 });
      const otherUser = seedSession({ user_id: 9015 });
      await runner.userSession.createMany({ data: [current, ...others, dead, otherUser] });

      await expect(revokeOtherUserSessions(runner, engine, 9014, current.sid!, 'logout_other')).resolves.toBe(2);
      await expect(runner.userSession.findUnique({ where: { sid: current.sid! } })).resolves.toMatchObject({
        status: USER_SESSION_STATUS_ACTIVE,
      });
      await expect(runner.userSession.findUnique({ where: { sid: otherUser.sid! } })).resolves.toMatchObject({
        status: USER_SESSION_STATUS_ACTIVE,
      });
      // The already-revoked row is not counted twice.
      await expect(revokeAllUserSessions(runner, engine, 9014, 'password_change')).resolves.toBe(1);
      await expect(
        runner.userSession.count({ where: { user_id: 9014, status: USER_SESSION_STATUS_ACTIVE } }),
      ).resolves.toBe(0);
      await expect(revokeAllUserSessions(runner, engine, 0, 'x')).rejects.toBeInstanceOf(UserSessionInvalidError);
    });

    it('lists the current session first and the rest by activity', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const user = await runner.user.create({ data: seedUser(`sessions-${9016}-${now}`, { auth_version: 3 }) });
      const older = seedSession({ user_id: user.id, user_auth_version: 3, last_active_at: now - 300 });
      const newer = seedSession({ user_id: user.id, user_auth_version: 3, last_active_at: now - 60 });
      const current = seedSession({ user_id: user.id, user_auth_version: 3, last_active_at: now - 900 });
      const staleAuth = seedSession({ user_id: user.id, user_auth_version: 2 });
      const expired = seedSession({ user_id: user.id, user_auth_version: 3, expires_at: now - 1 });
      await runner.userSession.createMany({ data: [older, newer, current, staleAuth, expired] });

      const listed = await listActiveUserSessions(runner, user.id, current.sid!, now);
      expect(listed.map((session) => session.sid)).toEqual([current.sid, newer.sid, older.sid]);
      expect(listed.every((session) => session.userAuthVersion === 3)).toBe(true);

      // The user's own auth version is what scopes the list; a user without one
      // has no sessions to show.
      await expect(listActiveUserSessions(runner, 999_999, '', now)).rejects.toBeInstanceOf(UserSessionInvalidError);
      await expect(listActiveUserSessions(runner, 0, '', now)).rejects.toBeInstanceOf(UserSessionInvalidError);
      const noVersion = await runner.user.create({ data: seedUser(`sessions-${9017}-${now}`, { auth_version: 0 }) });
      await expect(listActiveUserSessions(runner, noVersion.id, '', now)).rejects.toBeInstanceOf(UserSessionInvalidError);
    });

    it('deletes only what the retention allows', async () => {
      const { runner } = getStore();
      const now = nowSeconds();
      const retention = { issuanceWindowSeconds: 3600, revokedRetentionDays: 7 };
      const expiredPlain = seedSession({ user_id: 9018, created_at: now - 7200, expires_at: now - 60 });
      const revokedRecently = seedSession({
        user_id: 9018,
        created_at: now - 7200,
        expires_at: now - 60,
        status: USER_SESSION_STATUS_REVOKED,
        revoked_at: now - 60,
      });
      const revokedLongAgo = seedSession({
        user_id: 9018,
        created_at: now - 7200,
        expires_at: now - 60,
        status: USER_SESSION_STATUS_REVOKED,
        revoked_at: now - 8 * 24 * 60 * 60,
      });
      const stillYoung = seedSession({ user_id: 9018, created_at: now - 60, expires_at: now - 1 });
      await runner.userSession.createMany({ data: [expiredPlain, revokedRecently, revokedLongAgo, stillYoung] });

      await deleteExpiredUserSessions(runner, now, retention);
      await expect(
        runner.userSession.findMany({ where: { user_id: 9018 }, orderBy: { sid: 'asc' } }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sid: revokedRecently.sid }),
          expect.objectContaining({ sid: stillYoung.sid }),
        ]),
      );
      // A revoked row inside its retention survives as evidence; an expired row
      // that was issued inside the window survives because cleanup only trims
      // history, not recent activity.
      expect((await runner.userSession.findMany({ where: { user_id: 9018 } })).map((row) => row.sid)).not.toContain(
        expiredPlain.sid,
      );
      expect((await runner.userSession.findMany({ where: { user_id: 9018 } })).map((row) => row.sid)).not.toContain(
        revokedLongAgo.sid,
      );

      await expect(
        deleteExpiredUserSessions(runner, now, { issuanceWindowSeconds: 0, revokedRetentionDays: 7 }),
      ).rejects.toBeInstanceOf(UserSessionInvalidError);
      await expect(
        deleteOldRevokedUserSessions(runner, now, { issuanceWindowSeconds: 3600, revokedRetentionDays: 0 }),
      ).rejects.toBeInstanceOf(UserSessionInvalidError);

      // The revoked-only pass needs the revoke stamp to be old enough as well.
      await deleteOldRevokedUserSessions(runner, now, retention);
      await expect(
        runner.userSession.count({ where: { user_id: 9018, status: USER_SESSION_STATUS_REVOKED } }),
      ).resolves.toBe(1);
    });

    it('validates the authoritative session while holding the locks', async () => {
      const { runner, engine } = getStore();
      const now = nowSeconds();
      const user = await runner.user.create({
        data: seedUser(`auth-session-${9019}-${now}`, { auth_version: 3, status: USER_STATUS_ENABLED }),
      });
      const live = seedSession({ user_id: user.id, user_auth_version: 3, version: 2 });
      await runner.userSession.createMany({ data: [live] });
      const identity = {
        userId: user.id,
        sessionId: live.sid!,
        userAuthVersion: 3,
        sessionVersion: 2,
      };
      await runner.$transaction(async (tx) => validateAuthSessionWithTx(tx, engine, identity));

      // Every way the row or the account can disagree with the token, the answer
      // is the same: that identity is not live.
      const mutations: Array<() => Promise<unknown>> = [
        () => validateInTransaction(runner, engine, { ...identity, sessionVersion: 1 }),
        () => validateInTransaction(runner, engine, { ...identity, userAuthVersion: 2 }),
        () => validateInTransaction(runner, engine, { ...identity, sessionId: randomUUID() }),
        () => validateInTransaction(runner, engine, { ...identity, sessionId: 'pat:12' }),
        () => validateInTransaction(runner, engine, { ...identity, userId: 0 }),
      ];
      for (const mutate of mutations) {
        await expect(mutate()).rejects.toBeInstanceOf(UserSessionInactiveError);
      }
      // A revoked session and a disabled account are both refused, and neither
      // leaves a lock or a half-written row behind.
      await revokeUserSession(runner, engine, user.id, live.sid!, 'logout');
      await expect(validateInTransaction(runner, engine, identity)).rejects.toBeInstanceOf(UserSessionInactiveError);
      await runner.userSession.update({ where: { sid: live.sid! }, data: { status: USER_SESSION_STATUS_ACTIVE, revoked_at: 0 } });
      await runner.user.update({ where: { id: user.id }, data: { status: 2 } });
      await expect(validateInTransaction(runner, engine, identity)).rejects.toBeInstanceOf(UserSessionInactiveError);
    });
  });
}

/** Run the authoritative check inside its own transaction, as a ceremony does. */
function validateInTransaction(runner: UserSessionRunner, engine: DatabaseEngine, identity: Parameters<typeof validateAuthSessionWithTx>[2]): Promise<void> {
  return runner.$transaction(async (tx) => validateAuthSessionWithTx(tx, engine, identity));
}

let sqliteDirectory = '';
let sqliteService: DatabaseService | null = null;
let pgService: DatabaseService | null = null;
let pgDatabaseName = '';

beforeAll(async () => {
  // A fixed secret makes the digests and hashes reproducible across engines,
  // which is the property two deployments sharing one secret depend on.
  process.env.SESSION_SECRET = 'e2e-user-session-secret';
  process.env.LOG_SQL_DSN = '';
  sqliteDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'na-user-session-'));
  const sqlitePath = path.join(sqliteDirectory, 'one-api.db');
  process.env.SQL_DSN = '';
  process.env.SQLITE_PATH = sqlitePath;
  execFileSync(
    process.execPath,
    [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'],
    { cwd: root, env: { ...process.env, SQL_DSN: '', SQLITE_PATH: sqlitePath }, stdio: 'pipe' },
  );
  sqliteService = new DatabaseService(loadEnv());
  await sqliteService.onModuleInit();
});

afterAll(async () => {
  await sqliteService?.onModuleDestroy();
  if (sqliteDirectory !== '') fs.rmSync(sqliteDirectory, { recursive: true, force: true });
});

describeUserSessions('SQLite', () => {
  if (!sqliteService) throw new Error('the SQLite database never opened');
  return { runner: sqliteService.main as UserSessionRunner, engine: sqliteService.mainSource.engine };
});

if (pgAdminDsn === '') {
  console.warn(
    'TEST_PG_ADMIN_DSN is not set: the user session store was NOT verified on PostgreSQL in this run',
  );
} else {
  const scratch = `na_user_session_${process.pid}_${randomUUID().slice(0, 8)}`;
  function scratchDsn(): string {
    const url = new URL(pgAdminDsn);
    url.pathname = `/${scratch}`;
    return url.toString();
  }

  beforeAll(async () => {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${JSON.stringify(scratch)}`);
      pgDatabaseName = scratch;
    } finally {
      await admin.end();
    }
    execFileSync(
      process.execPath,
      [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'postgres', 'main'],
      { cwd: root, env: { ...process.env, SQL_DSN: scratchDsn(), SQLITE_PATH: '' }, stdio: 'pipe' },
    );
    const env = loadEnv();
    env.database.sqlDsn = scratchDsn();
    pgService = new DatabaseService(env);
    await pgService.onModuleInit();
  }, 300_000);

  afterAll(async () => {
    if (pgDatabaseName === '') return;
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [pgDatabaseName],
      );
      await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(pgDatabaseName)}`);
    } finally {
      await admin.end();
    }
  }, 120_000);

  describeUserSessions('PostgreSQL', () => {
    if (!pgService) throw new Error('the PostgreSQL database never opened');
    return { runner: pgService.main as UserSessionRunner, engine: pgService.mainSource.engine };
  });
}
