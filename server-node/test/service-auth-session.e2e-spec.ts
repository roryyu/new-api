/**
 * `src/service/auth-session.ts` against real databases and a real HTTP response.
 *
 * The properties this suite exists for are the ones the OWASP session guidance
 * states and an operator cannot debug any other way:
 *
 * - A login writes a session row whose credential columns hold digests only, and
 *   the secret itself leaves the gateway once — in the `HttpOnly` refresh
 * cookie. Serializing a bundle must not carry it, because the original tags that field
 *   `json:"-"`.
 * - Rotation gives one caller one successor secret. Concurrent duplicates and
 *   in-window replay receive that same successor; replay after the former grace
 *   window revokes the whole session family.
 * - An access JWT is worthless without its row: a revoked, expired, superseded
 *   or mismatched session is refused even though the JWT still verifies.
 * - A security change keeps one browser session alive and kills every other one,
 *   so a password change is not a suggestion to an attacker who is already in.
 * - The cookie attributes (`HttpOnly`, `SameSite=Strict`, path scoping, `Secure`)
 *   are asserted on the `Set-Cookie` header a live Express response sends.
 *
 * SQLite runs always. PostgreSQL runs when `TEST_PG_ADMIN_DSN` is set; MySQL is
 * not reachable from this run and is recorded as unverified. The cookie checks
 * run once, on SQLite, because they test the HTTP layer rather than SQL.
 *
 * Every case scopes itself to its own users and rows: the engines share tables.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type { Prisma } from '../generated/sqlite';

import { loadEnv, type ServerEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import {
  USER_SESSION_STATUS_ACTIVE,
  USER_SESSION_STATUS_REVOKED,
  UserSessionInactiveError,
  UserSessionIssuanceLimitError,
  UserSessionLimitError,
  UserSessionNotFoundError,
  getUserSessionBySID,
  type UserSessionRecord,
} from '../src/model/user-session';
import {
  AuthSessionService,
  LoginSessionInvalidError,
  LoginSessionMismatchError,
  LoginSessionRevokedError,
  REFRESH_COOKIE_NAME,
  RefreshRaceError,
  RefreshTokenInvalidError,
  SESSION_HINT_COOKIE_NAME,
  authSessionErrorCode,
  formatAuthError,
  type AuthBundle,
} from '../src/service/auth-session';
import { LOGIN_SESSION_TTL_MS, parseAccessToken } from '../src/service/auth-token';

const root = path.resolve(__dirname, '..');
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';

/** The 30-day session lifetime, in the unix seconds the columns hold. */
const SESSION_SECONDS = Math.floor(LOGIN_SESSION_TTL_MS / 1000);

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** The columns the original schema makes `NOT NULL` without a default. */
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
 * `aff_code` is unique and exactly `varchar(32)` wide: SQLite stores a longer
 * string and PostgreSQL rejects it, so a fixture code is 16 random bytes in hex.
 */
function seedUser(
  username: string,
  overrides: Partial<Prisma.UserUncheckedCreateInput> = {},
): Prisma.UserUncheckedCreateInput {
  return { ...EMPTY_USER, aff_code: randomBytes(16).toString('hex'), ...overrides, username };
}

/** The browser-side facts a session is issued from. */
const CONTEXT = { ip: '203.0.113.9', userAgent: 'E2E-Agent' };

interface Store {
  database: DatabaseService;
  service: AuthSessionService;
  /** A service with its own limits, for the paths that cap issuance. */
  withLimits: (activeLimit: number, issuanceLimit: number) => AuthSessionService;
  /** A fresh account, because the issuance caps are counted per user. */
  newUser: (label: string, overrides?: Partial<Prisma.UserUncheckedCreateInput>) => Promise<number>;
}

/**
 * Read one session row back through the ported store, so the assertions are on
 * normalized numbers rather than on the `bigint` values Prisma returns.
 */
function rowOf(store: Store, sid: string): Promise<UserSessionRecord> {
  return getUserSessionBySID(store.database.main, sid);
}

function describeAuthSession(label: string, getStore: () => Store): void {
  describe(`the login session on ${label}`, () => {
    it('stores only digests and hands the secret out once', async () => {
      const store = getStore();
      const userId = await store.newUser('digest');
      const bundle = await store.service.createLoginSession(userId, 'password', CONTEXT);

      expect(bundle.token_type).toBe('Bearer');
      expect(bundle.session.sid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      expect(bundle.session.current).toBe(true);
      expect(bundle.session.login_method).toBe('password');
      expect(bundle.session.ip).toBe(CONTEXT.ip);

      // The cookie value is `<sid>.<secret>`: the id routes to a row, the secret
      // is what that row is matched by, and neither reaches the database as is.
      const [sid, secret] = bundle.refreshToken.split('.');
      expect(sid).toBe(bundle.session.sid);
      expect(secret).toHaveLength(64);

      const row = await rowOf(store, sid);
      expect(row.refreshHash).toHaveLength(64);
      expect(row.refreshHash).not.toContain(secret);
      expect(row.previousRefreshHash).toBe('');
      expect(row.previousValidUntil).toBe(0);
      expect(row.status).toBe(USER_SESSION_STATUS_ACTIVE);
      expect(row.revokedAt).toBe(0);
      expect(row.userAuthVersion).toBe(1);
      expect(row.version).toBe(1);
      expect(row.expiresAt).toBeGreaterThan(nowSeconds() + SESSION_SECONDS - 60);
      expect(JSON.stringify(row)).not.toContain(secret);

      // The bundle's own serialization is what a controller writes as a body, and
      // The original tags the refresh token `json:"-"`.
      expect(JSON.stringify(bundle)).not.toContain(secret);

      // The access JWT names the row it came from, at the account's version.
      const identity = await parseAccessToken(bundle.access_token);
      expect(identity).toEqual({
        userId,
        sessionId: sid,
        userAuthVersion: 1,
        sessionVersion: 1,
      });
    });

    it('defaults and caps the audit metadata the way the columns are sized', async () => {
      const store = getStore();
      const userId = await store.newUser('metadata');
      const bundle = await store.service.createLoginSession(userId, '   ', {
        ip: ''.padEnd(80, '.'),
        userAgent: 'u'.repeat(600),
      });
      const row = await rowOf(store, bundle.session.sid);
      // A blank login method is recorded as unknown, because a blank one makes
      // the session list unexplainable.
      expect(row.loginMethod).toBe('unknown');
      expect(row.ip).toHaveLength(64);
      expect(row.userAgent).toHaveLength(512);
    });

    it('refuses an account that cannot hold a session', async () => {
      const store = getStore();
      const disabled = await store.newUser('disabled', { status: 2 });
      await expect(
        store.service.createLoginSession(disabled, 'password', CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionInvalidError);

      const userId = await store.newUser('fence');
      await store.service.createLoginSession(userId, 'password', CONTEXT);
      // Proving the credential at a version the account no longer holds is not a
      // login: the ceremony that did the proving is stale.
      await expect(
        store.service.createLoginSessionAtAuthVersion(userId, 99, 'password', CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionRevokedError);
      await expect(
        store.service.createLoginSessionAtAuthVersion(userId, 0, 'password', CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionInvalidError);
      // Both refusals wrote nothing, so the live session is still the only one.
      await expect(
        store.database.main.userSession.count({ where: { user_id: userId } }),
      ).resolves.toBe(1);

      // A ceremony that proves at the account's current version does log in.
      const fresh = await store.service.createLoginSessionAtAuthVersion(userId, 1, 'oauth', CONTEXT);
      expect(fresh.session.login_method).toBe('oauth');
      await store.service.revokeByRefreshToken(fresh.refreshToken, '', 'logout');
    });

    it('caps live sessions and issuance before it writes a row', async () => {
      const store = getStore();
      const capped = store.withLimits(2, 3);
      const userId = await store.newUser('caps');

      await capped.createLoginSession(userId, 'password', CONTEXT);
      await capped.createLoginSession(userId, 'password', CONTEXT);
      await expect(capped.createLoginSession(userId, 'password', CONTEXT)).rejects.toBeInstanceOf(
        UserSessionLimitError,
      );
      expect(authSessionErrorCode(new UserSessionLimitError())).toEqual({
        status: 409,
        code: 'AUTH_SESSION_LIMIT',
      });

      // The issuance cap counts rows ever created, so revoking to dodge the
      // active-session cap does not buy a fresh allowance.
      const burst = store.withLimits(50, 3);
      const burstUser = await store.newUser('burst');
      const tokens: string[] = [];
      for (let i = 0; i < 3; i++) {
        tokens.push((await burst.createLoginSession(burstUser, 'password', CONTEXT)).refreshToken);
      }
      await expect(burst.createLoginSession(burstUser, 'password', CONTEXT)).rejects.toBeInstanceOf(
        UserSessionIssuanceLimitError,
      );
      expect(authSessionErrorCode(new UserSessionIssuanceLimitError())).toEqual({
        status: 429,
        code: 'AUTH_SESSION_ISSUANCE_LIMIT',
      });
      await expect(
        store.database.main.userSession.count({ where: { user_id: burstUser } }),
      ).resolves.toBe(3);
    });

    it('enforces both session caps when logins arrive concurrently', async () => {
      const store = getStore();
      const cases = [
        { activeLimit: 2, issuanceLimit: 20, error: UserSessionLimitError },
        { activeLimit: 50, issuanceLimit: 3, error: UserSessionIssuanceLimitError },
      ];
      for (const [index, { activeLimit, issuanceLimit, error }] of cases.entries()) {
        const capped = store.withLimits(activeLimit, issuanceLimit);
        const userId = await store.newUser(`concurrent-caps-${index}`);
        const outcomes = await Promise.allSettled(
          Array.from({ length: 8 }, () => capped.createLoginSession(userId, 'password', CONTEXT)),
        );
        const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
        const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
        const expected = Math.min(activeLimit, issuanceLimit);
        expect(fulfilled).toHaveLength(expected);
        expect(rejected).toHaveLength(8 - expected);
        for (const outcome of rejected) {
          expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(error);
        }
        await expect(
          store.database.main.userSession.count({ where: { user_id: userId } }),
        ).resolves.toBe(expected);
      }
    });

    it('refuses a token that is not a refresh token', async () => {
      const store = getStore();
      const userId = await store.newUser('malformed');
      const bundle = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const sid = bundle.session.sid;

      const notRefreshTokens = [
        '',
        'no-dot',
        `${sid}.`,
        `${sid}.secret.more`,
        `not-a-uuid.${'s'.repeat(8)}`,
      ];
      for (const token of notRefreshTokens) {
        await expect(store.service.refreshLoginSession(token, '', CONTEXT)).rejects.toBeInstanceOf(
          RefreshTokenInvalidError,
        );
      }
      expect(store.service.refreshTokenSID(bundle.refreshToken)).toEqual({ sid, ok: true });
      expect(store.service.refreshTokenSID('junk')).toEqual({ sid: '', ok: false });

      // A token that names a different session than the caller expects is a mix,
      // not a refresh: the two ids come from different cookies.
      await expect(
        store.service.refreshLoginSession(bundle.refreshToken, randomUUID(), CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionMismatchError);
      expect(authSessionErrorCode(new LoginSessionMismatchError())).toEqual({
        status: 409,
        code: 'AUTH_SESSION_MISMATCH',
      });
      // Nothing above rotated or revoked the row.
      expect((await rowOf(store, sid)).status).toBe(USER_SESSION_STATUS_ACTIVE);
      // A logout that carries an unparseable cookie revokes nothing and succeeds:
      // the caller wanted that session gone.
      await expect(store.service.revokeByRefreshToken('junk', '', 'logout')).resolves.toBeUndefined();
      await expect(
        store.service.revokeByRefreshToken(bundle.refreshToken, randomUUID(), 'logout'),
      ).rejects.toBeInstanceOf(LoginSessionMismatchError);
    });

    it('shares the successor during refresh grace and revokes only after grace closes', async () => {
      const store = getStore();
      const userId = await store.newUser('rotate');
      const first = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const sid = first.session.sid;

      const rotated = await store.service.refreshLoginSession(first.refreshToken, '', CONTEXT);
      expect(rotated.bundle.refreshToken).not.toBe(first.refreshToken);
      expect(rotated.user).toMatchObject({ id: userId, username: expect.any(String), auth_version: 1 });
      const afterFirstRotation = await rowOf(store, sid);
      expect(afterFirstRotation.previousRefreshHash).not.toBe('');
      expect(afterFirstRotation.previousValidUntil).toBeGreaterThan(nowSeconds());

      const race = await store.service.refreshLoginSession(first.refreshToken, '', CONTEXT);
      expect(race.bundle.refreshToken).toBe(rotated.bundle.refreshToken);
      expect(race.bundle.session.sid).toBe(sid);
      expect((await rowOf(store, sid)).status).toBe(USER_SESSION_STATUS_ACTIVE);
      const rotatedIdentity = await parseAccessToken(rotated.bundle.access_token);

      await store.database.main.userSession.update({
        where: { sid },
        data: { previous_valid_until: BigInt(nowSeconds() - 1) },
      });
      await expect(
        store.service.refreshLoginSession(first.refreshToken, '', CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionRevokedError);

      const dead = await rowOf(store, sid);
      expect(dead.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(dead.revokedReason).toBe('refresh_reuse');
      expect(dead.revokedAt).not.toBe(0);
      await expect(
        store.service.refreshLoginSession(rotated.bundle.refreshToken, '', CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionRevokedError);
      await expect(store.service.validateLoginSession(rotatedIdentity)).rejects.toBeInstanceOf(
        LoginSessionRevokedError,
      );
    });

    it('gives concurrent duplicate refreshes the same successor without revocation', async () => {
      const store = getStore();
      const userId = await store.newUser('rotate-race');
      const first = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const outcomes = await Promise.allSettled([
        store.service.refreshLoginSession(first.refreshToken, '', CONTEXT),
        store.service.refreshLoginSession(first.refreshToken, '', CONTEXT),
      ]);
      expect(outcomes.every((outcome) => outcome.status === 'fulfilled')).toBe(true);
      const [left, right] = outcomes as PromiseFulfilledResult<
        Awaited<ReturnType<AuthSessionService['refreshLoginSession']>>
      >[];
      expect(left.value.bundle.refreshToken).toBe(right.value.bundle.refreshToken);
      expect(left.value.bundle.session.sid).toBe(first.session.sid);
      expect((await rowOf(store, first.session.sid)).status).toBe(USER_SESSION_STATUS_ACTIVE);
      expect(authSessionErrorCode(new RefreshRaceError())).toEqual({
        status: 409,
        code: 'AUTH_REFRESH_RACE',
      });
    });

    it('refuses an expired session and one whose account moved', async () => {
      const store = getStore();
      const userId = await store.newUser('expiry');
      const expired = await store.service.createLoginSession(userId, 'password', CONTEXT);
      await store.database.main.userSession.update({
        where: { sid: expired.session.sid },
        data: { expires_at: BigInt(nowSeconds() - 1) },
      });
      await expect(
        store.service.refreshLoginSession(expired.refreshToken, '', CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionRevokedError);
      await expect(
        store.service.validateLoginSession(await parseAccessToken(expired.access_token)),
      ).rejects.toBeInstanceOf(LoginSessionRevokedError);

      // An account whose auth version moved away from the session's is a session
      // that was invalidated, and refresh is where that gets noticed.
      const live = await store.service.createLoginSession(userId, 'password', CONTEXT);
      await store.database.main.user.update({
        where: { id: userId },
        data: { auth_version: BigInt(7) },
      });
      await expect(
        store.service.refreshLoginSession(live.refreshToken, '', CONTEXT),
      ).rejects.toBeInstanceOf(LoginSessionRevokedError);
      const row = await rowOf(store, live.session.sid);
      expect(row.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(row.revokedReason).toBe('user_security_changed');

      // A session id the store never had is a bad token, not a server error.
      await expect(
        store.service.refreshLoginSession(`${randomUUID()}.${'s'.repeat(64)}`, '', CONTEXT),
      ).rejects.toBeInstanceOf(RefreshTokenInvalidError);
    });

    it('refuses an access token whose session is gone', async () => {
      const store = getStore();
      const userId = await store.newUser('validate');
      const bundle = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const identity = await parseAccessToken(bundle.access_token);

      await expect(store.service.validateLoginSession(identity)).resolves.toMatchObject({
        session: { sid: identity.sessionId },
        user: { id: userId },
      });
      await expect(store.service.validateStepUpIdentity(identity)).resolves.toBeUndefined();

      // Every way the token and the row can disagree is a revoked session, and a
      // JWT that still verifies is not evidence of anything.
      const bypasses = [
        { ...identity, userId: identity.userId + 1_000_000 },
        { ...identity, sessionVersion: identity.sessionVersion + 1 },
        { ...identity, userAuthVersion: identity.userAuthVersion + 1 },
      ];
      for (const wrong of bypasses) {
        await expect(store.service.validateLoginSession(wrong)).rejects.toBeInstanceOf(
          LoginSessionRevokedError,
        );
      }
      // A session id with no row is the account that was deleted, not a dead
      // session: the original reports the missing record instead of a failed login.
      await expect(
        store.service.validateLoginSession({ ...identity, sessionId: randomUUID() }),
      ).rejects.toBeInstanceOf(UserSessionNotFoundError);
      // A session id bound to a personal access token is validated as an access
      // token, exactly as the original does: with no such token row, it reports
      // the inactive session rather than a failed login.
      await expect(
        store.service.validateStepUpIdentity({ ...identity, sessionId: 'pat:12' }),
      ).rejects.toBeInstanceOf(UserSessionInactiveError);

      // The cookie alone can log a user out, and only with the right digest.
      await store.service.revokeByRefreshToken(bundle.refreshToken, identity.sessionId, 'logout');
      const row = await rowOf(store, identity.sessionId);
      expect(row.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(row.revokedReason).toBe('logout');
      await expect(store.service.validateLoginSession(identity)).rejects.toBeInstanceOf(
        LoginSessionRevokedError,
      );
    });

    it('keeps one browser session across a security change', async () => {
      const store = getStore();
      const userId = await store.newUser('advance');
      const kept = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const other = await store.service.createLoginSession(userId, 'passkey', CONTEXT);
      const identity = await parseAccessToken(kept.access_token);

      const advanced = await store.service.advanceCurrentSessionSecurity(
        identity,
        'password_changed',
      );
      expect(advanced).not.toBeNull();
      const next = await parseAccessToken((advanced as AuthBundle).access_token);
      expect(next).toEqual({
        userId,
        sessionId: identity.sessionId,
        userAuthVersion: 2,
        sessionVersion: 2,
      });

      // The account moved, this session moved with it, the other one did not.
      const user = await store.database.main.user.findUnique({ where: { id: userId } });
      expect(Number(user?.auth_version)).toBe(2);
      expect((await rowOf(store, identity.sessionId)).status).toBe(USER_SESSION_STATUS_ACTIVE);
      const revokedOther = await rowOf(store, other.session.sid);
      expect(revokedOther.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(revokedOther.revokedReason).toBe('password_changed');

      // The JWT minted before the change is dead; the replacement works.
      await expect(store.service.validateLoginSession(identity)).rejects.toBeInstanceOf(
        LoginSessionRevokedError,
      );
      await expect(store.service.validateLoginSession(next)).resolves.toBeTruthy();

      // A change that already bumped the version in its own transaction advances
      // to the stored version, and refuses one that is not a step forward.
      // A mutation that bumped the account's version inside its own transaction
      // (a password change) advances this session to what the row now holds.
      const third = await store.service.createLoginSession(userId, 'oauth', CONTEXT);
      const thirdIdentity = await parseAccessToken(third.access_token);
      expect(thirdIdentity.userAuthVersion).toBe(2);
      await store.database.main.user.update({
        where: { id: userId },
        data: { auth_version: BigInt(3) },
      });
      const toVersion = await store.service.advanceCurrentSessionToUserVersion(
        thirdIdentity,
        'email_changed',
      );
      expect(toVersion).not.toBeNull();
      const advancedAgain = await rowOf(store, thirdIdentity.sessionId);
      expect(advancedAgain.userAuthVersion).toBe(3);
      expect(advancedAgain.version).toBe(thirdIdentity.sessionVersion + 1);
      // The same identity cannot advance it twice. The account check passes — its
      // version is still ahead of the one the stale token names — so the refusal
      // comes from the session row, which no longer holds that version. The original
      // reports the same `ErrUserSessionInactive` here, and this port does too.
      await expect(
        store.service.advanceCurrentSessionToUserVersion(thirdIdentity, 'again'),
      ).rejects.toBeInstanceOf(UserSessionInactiveError);
    });

    it('revokes every browser session for a token-bound change', async () => {
      const store = getStore();
      const userId = await store.newUser('pat-advance');
      const first = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const second = await store.service.createLoginSession(userId, 'password', CONTEXT);

      // A change made with a personal access token has no browser session to
      // keep, so all of them sign in again at the new auth version and the token
      // itself stays valid.
      const bundle = await store.service.advanceCurrentSessionSecurity(
        { userId, sessionId: 'pat:7', userAuthVersion: 1, sessionVersion: 1 },
        'token_rotation',
      );
      expect(bundle).toBeNull();
      for (const sid of [first.session.sid, second.session.sid]) {
        const row = await rowOf(store, sid);
        expect(row.status).toBe(USER_SESSION_STATUS_REVOKED);
        expect(row.revokedReason).toBe('token_rotation');
      }
      const user = await store.database.main.user.findUnique({ where: { id: userId } });
      expect(Number(user?.auth_version)).toBe(2);
    });

    it('validates a server-side session reference', async () => {
      const store = getStore();
      const userId = await store.newUser('reference');
      const bundle = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const sid = bundle.session.sid;

      await expect(store.service.validateSessionReference(userId, sid)).resolves.toEqual({
        userId,
        sessionId: sid,
        userAuthVersion: 1,
        sessionVersion: 1,
      });
      // The callback cannot pick the identity: another user's session id does not
      // become theirs because the request said so.
      await expect(
        store.service.validateSessionReference(userId + 1_000_000, sid),
      ).rejects.toBeInstanceOf(LoginSessionRevokedError);
      await expect(store.service.validateSessionReference(0, sid)).rejects.toBeInstanceOf(
        LoginSessionInvalidError,
      );
      await expect(store.service.validateSessionReference(userId, '  ')).rejects.toBeInstanceOf(
        LoginSessionInvalidError,
      );
      // An id with no row is a missing record, which the console maps to a server
      // error rather than a failed login.
      await expect(
        store.service.validateSessionReference(userId, randomUUID()),
      ).rejects.toBeInstanceOf(UserSessionNotFoundError);
    });

    it('lists the sessions a user can look at', async () => {
      const store = getStore();
      const userId = await store.newUser('list');
      const first = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const second = await store.service.createLoginSession(userId, 'passkey', CONTEXT);
      const third = await store.service.createLoginSession(userId, 'oauth', CONTEXT);
      await store.service.revokeByRefreshToken(third.refreshToken, '', 'logout');

      const listed = await store.service.listLoginSessions(userId, second.session.sid);
      // The current session is listed first even though it also satisfies the
      // query for the others; the rest are ordered by activity, which for rows
      // written in the same second is not something this suite may assume.
      expect(listed[0].sid).toBe(second.session.sid);
      expect(listed.map((session) => session.sid).sort()).toEqual(
        [second.session.sid, first.session.sid].sort(),
      );
      expect(listed[0].current).toBe(true);
      expect(listed[1].current).toBe(false);
      expect(listed[0].login_method).toBe('passkey');
      expect(listed[0].expires_at).toBeGreaterThan(nowSeconds());
      // A revoked row stays out of the list, and so does the reason it died: an
      // account page is readable by anyone who is logged in.
      expect(JSON.stringify(listed)).not.toContain('logout');
    });

    it('maps failures to codes and keeps secrets out of the audit line', async () => {
      const store = getStore();
      const userId = await store.newUser('codes');
      const bundle = await store.service.createLoginSession(userId, 'password', CONTEXT);
      const secret = bundle.refreshToken.split('.')[1];

      await store.database.main.userSession.update({
        where: { sid: bundle.session.sid },
        data: { expires_at: BigInt(nowSeconds() - 1) },
      });
      let thrown: unknown;
      await store.service
        .refreshLoginSession(bundle.refreshToken, '', CONTEXT)
        .catch((error: unknown) => {
          thrown = error;
        });
      expect(authSessionErrorCode(thrown)).toEqual({ status: 401, code: 'AUTH_SESSION_REVOKED' });

      // An audit line must be readable without being a credential.
      const audit = `${formatAuthError(thrown)} ${JSON.stringify(authSessionErrorCode(thrown))}`;
      expect(audit).not.toContain(secret);
      expect(audit).not.toContain(bundle.access_token);
      expect(formatAuthError(undefined)).toBe('');
      expect(authSessionErrorCode(new Error('boom'))).toEqual({
        status: 500,
        code: 'AUTH_INTERNAL_ERROR',
      });
      expect(authSessionErrorCode(new RefreshTokenInvalidError())).toEqual({
        status: 401,
        code: 'AUTH_UNAUTHORIZED',
      });
    });
  });
}

let sqliteDirectory = '';
let sqliteService: DatabaseService | null = null;
let pgService: DatabaseService | null = null;
let pgStore: Store | null = null;
let pgDatabaseName = '';
let userSeq = 9_100_000;

function makeStore(database: DatabaseService): Store {
  const service = new AuthSessionService(database, loadEnv());
  return {
    database,
    service,
    withLimits: (activeLimit, issuanceLimit) => {
      const scoped: ServerEnv = structuredClone(loadEnv());
      scoped.security.userSessionActiveLimit = activeLimit;
      scoped.security.userSessionIssuanceLimit = issuanceLimit;
      scoped.security.userSessionIssuanceWindowSeconds = 3_600;
      return new AuthSessionService(database, scoped);
    },
    newUser: async (label, overrides = {}) => {
      userSeq += 1;
      const created = await database.main.user.create({
        data: seedUser(`${label}-${userSeq}`, overrides),
      });
      return created.id;
    },
  };
}

let sqliteStore: Store | null = null;

beforeAll(async () => {
  // A fixed secret makes the digests and JWTs reproducible across engines and
  // runs, which is what two deployments sharing one secret rely on.
  process.env.SESSION_SECRET = 'e2e-auth-session-secret';
  process.env.LOG_SQL_DSN = '';
  sqliteDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'na-auth-session-'));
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
  sqliteStore = makeStore(sqliteService);
}, 180_000);

afterAll(async () => {
  await sqliteService?.onModuleDestroy();
  await pgService?.onModuleDestroy();
  fs.rmSync(sqliteDirectory, { recursive: true, force: true });
});

describeAuthSession('SQLite', () => {
  if (!sqliteStore) throw new Error('the SQLite database never opened');
  return sqliteStore;
});

/**
 * The cookie attributes, asserted on the `Set-Cookie` headers a live Express
 * response actually sends, because the header is what the browser decides from.
 */
describe('the session cookies over HTTP', () => {
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    const store = sqliteStore;
    if (!store) throw new Error('the SQLite database never opened');
    const express = (await import('express')).default;
    const app = express();
    // TLS serving settings on purpose: `Secure` is a policy the gateway states,
    // and it has to appear in the header when it is on.
    const env: ServerEnv = structuredClone(loadEnv());
    env.security.sessionCookieSecure = true;
    const service = new AuthSessionService(store.database, env);
    const userId = await store.newUser('cookies');

    app.get('/issue', (_req, res) => {
      void service
        .createLoginSession(userId, 'password', CONTEXT)
        .then((bundle) => service.writeRefreshCookie(res, bundle.refreshToken))
        .then(() => res.status(204).end())
        .catch((error: unknown) => res.status(500).send(String(error)));
    });
    app.get('/clear', (_req, res) => {
      service.clearRefreshCookie(res);
      res.status(204).end();
    });
    server = app.listen(0);
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends a credential cookie the page cannot read and a hint it can', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/issue`);
    expect(response.status).toBe(204);
    const cookies = parseCookies(response.headers.getSetCookie());
    const refresh = cookies.get(REFRESH_COOKIE_NAME);
    const hint = cookies.get(SESSION_HINT_COOKIE_NAME);
    expect(refresh).toBeDefined();
    expect(hint).toBeDefined();

    // The refresh cookie is the credential: script cannot read it, it goes only
    // to the auth endpoints, and it is `Secure` because the gateway says so.
    expect(refresh!.attributes).toContain('HttpOnly');
    expect(refresh!.attributes).toContain('SameSite=Strict');
    expect(refresh!.attributes).toContain('Secure');
    expect(refresh!.attributes).toMatch(/Path=\/api\/user\/auth/);
    expect(refresh!.value).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9]{64}$/);
    expect(Number(refresh!.attributes.match(/Max-Age=(\d+)/)?.[1] ?? 0)).toBeGreaterThan(1_000);

    // The hint names nobody: a constant, readable by script, so a cold page knows
    // it is looking at an anonymous visitor without a request that must 401.
    expect(hint!.value).toBe('1');
    expect(hint!.attributes).not.toContain('HttpOnly');
    expect(hint!.attributes).toContain('SameSite=Strict');
    expect(hint!.attributes).toContain('Path=/');
  });

  it('clears both cookies together, never one without the other', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/clear`);
    expect(response.status).toBe(204);
    const cookies = parseCookies(response.headers.getSetCookie());
    expect([...cookies.keys()].sort()).toEqual(
      [REFRESH_COOKIE_NAME, SESSION_HINT_COOKIE_NAME].sort(),
    );
    for (const name of [REFRESH_COOKIE_NAME, SESSION_HINT_COOKIE_NAME]) {
      const cookie = cookies.get(name);
      expect(cookie).toBeDefined();
      expect(cookie!.value).toBe('');
      // An expiry in the past is what actually removes it, and both ride the same
      // response so no logout path can clear one and leave the other.
      expect(cookie!.attributes).toMatch(/Expires=/);
      expect(new Date(cookie!.attributes.match(/Expires=([^;]+)/)![1]).getTime()).toBeLessThan(
        Date.now(),
      );
    }
  });
});

/** Split `Set-Cookie` headers into cookie name, value and attributes. */
function parseCookies(headers: string[]): Map<string, { value: string; attributes: string }> {
  const out = new Map<string, { value: string; attributes: string }>();
  for (const header of headers) {
    const [pair, ...rest] = header.split(';');
    const separator = pair.indexOf('=');
    out.set(pair.slice(0, separator).trim(), {
      value: decodeURIComponent(pair.slice(separator + 1)),
      attributes: rest.map((attribute) => attribute.trim()).join('; '),
    });
  }
  return out;
}

if (pgAdminDsn === '') {
  console.warn(
    'TEST_PG_ADMIN_DSN is not set: the login session was NOT verified on PostgreSQL in this run',
  );
} else {
  const scratch = `na_auth_session_${process.pid}_${randomUUID().slice(0, 8)}`;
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
    pgStore = makeStore(pgService);
  }, 300_000);

  afterAll(async () => {
    if (pgDatabaseName === '') return;
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      // A connection still open on the database makes the drop fail, so the
      // scratch database is terminated first, as an operator would. The name is
      // bound as a parameter here, because in a `WHERE` a double-quoted word is
      // an identifier to PostgreSQL, not the string this comparison needs.
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [pgDatabaseName],
      );
      await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(pgDatabaseName)}`);
    } finally {
      await admin.end();
    }
  }, 120_000);

  describeAuthSession('PostgreSQL', () => {
    if (!pgStore) throw new Error('the PostgreSQL database never opened');
    return pgStore;
  });
}
