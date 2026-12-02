/**
 * Port of `service/auth_session.go`: the browser session a dashboard login
 * leaves behind, and every way it is later spent, rotated, advanced or revoked.
 *
 * The shape the console sees is fixed by Go and carried over verbatim — the
 * error messages, the `AUTH_*` codes with their statuses, the cookie names, and
 * the fact that a refresh hands back a whole new access token rather than
 * extending the old one.
 *
 * What the OWASP session rules require here, and where this file enforces it:
 *
 * - The credential a browser holds is a *random 64-character secret* that is
 *   never stored; only its HMAC under a purpose-derived key reaches the
 *   database (`hashRefreshSecret`). A dump of `user_sessions` therefore contains
 *   no usable session material.
 * - Rotation is a compare-and-swap inside `model/user-session.ts`, so exactly one
 *   concurrent refresh wins. The successor is derived from the presented secret
 *   (`deriveNextRefreshSecret`) rather than redrawn.
 * - A *recognised* previous secret is a bounded refresh race inside its grace
 *   window and returns the same successor bundle. Replaying it after the window
 *   revokes the whole session and issues no credentials.
 * - `uv`/`sv` fencing ties every access JWT to one row: a security change bumps
 *   the user's auth version and advances the current session's own version, so
 *   old JWTs die while the browser keeps its session id.
 * - Issuance is capped twice (live sessions per user, sessions issued per
 *   window) in the same transaction that writes the row, under the account lock,
 *   so concurrent logins cannot exceed either cap.
 * - The refresh cookie is `HttpOnly`, `SameSite=Strict`, path-scoped to the auth
 *   endpoints, and `Secure` whenever the gateway is served over TLS. The one
 *   script-readable cookie (`SESSION_HINT_COOKIE_NAME`) carries the constant "1"
 *   and no identity; authorization never reads it. See `writeSessionHintCookie`
 *   for what it is for.
 *
 * The Redis session cache is not ported; the database answers every request.
 * Personal access token identities are validated against their own token row.
 */

import { randomUUID } from 'node:crypto';

import { Injectable, Optional } from '@nestjs/common';
import type { Response } from 'express';

import type { UserSessionInput, UserSessionRecord } from '../model/user-session';
import type { AuthSessionIdentity } from '../model/auth-flow';
import { generateHMACWithKey, generateRandomCharsKey, hmacEqual } from '../common/crypto';
import type { ServerEnv } from '../config/env';
import { loadEnv } from '../config/env';
// A value import, not `import type`: Nest reads the constructor parameter types
// off the emitted metadata, and a type-only import makes its own dependency
// unresolvable at startup.
import { DatabaseService } from '../db/database';
import type { DatabaseEngine } from '../db/dsn';
import {
  USER_SESSION_STATUS_ACTIVE,
  UserSessionInactiveError,
  UserSessionIssuanceLimitError,
  UserSessionLimitError,
  UserSessionRefreshInvalidError,
  UserSessionRefreshRaceError,
  UserSessionRefreshReuseError,
  advanceUserSessionAuthVersion,
  countActiveUserSessions,
  countUserSessionsCreatedSince,
  createUserSession,
  getUserSessionCached,
  listActiveUserSessions,
  publishCreatedUserSession,
  revokeAllUserSessions,
  revokeOtherUserSessions,
  revokeUserSession,
  revokeUserSessionByRefreshHash,
  rotateUserSessionRefresh,
} from '../model/user-session';
import { lockForUpdate } from '../model/sql-lock';
import { ACCESS_TOKEN_SESSION_PREFIX, validateAccessTokenIdentity } from '../model/user-access-token';
import {
  UserNotFoundError,
  bumpUserAuthVersion,
  getSelfUserById,
  getUserCache,
  isUserEnabled,
  type SelfUser,
  type UserBase,
} from '../model/user';
import {
  LOGIN_SESSION_TTL_MS,
  REFRESH_PREVIOUS_TOKEN_WINDOW_MS,
  AuthTokenExpiredError,
  AuthTokenInvalidError,
  authSigningKey,
  issueAccessToken,
} from './auth-token';

export { AuthTokenInvalidError } from './auth-token';

/** `service/auth_session.go:16-23`. */
export const REFRESH_COOKIE_NAME = 'new_api_refresh';
export const SESSION_HINT_COOKIE_NAME = 'new_api_has_session';
export const SESSION_HINT_COOKIE_VALUE = '1';

/** `service/auth_session.go:352`, the expiry a cleared cookie carries. */
const EPOCH_COOKIE = new Date(1000);

/** `service/auth_session.go:26-31`, the five plain sentinel errors Go declares. */
export class AuthSessionError extends Error {
  constructor(message: string, name: string) {
    super(message);
    this.name = name;
  }
}

export class LoginSessionInvalidError extends AuthSessionError {
  constructor() {
    super('login session is invalid', 'LoginSessionInvalidError');
  }
}

export class LoginSessionRevokedError extends AuthSessionError {
  constructor() {
    super('login session is revoked', 'LoginSessionRevokedError');
  }
}

export class LoginSessionMismatchError extends AuthSessionError {
  constructor() {
    super('login session does not match the expected session', 'LoginSessionMismatchError');
  }
}

export class RefreshTokenInvalidError extends AuthSessionError {
  constructor() {
    super('refresh token is invalid', 'RefreshTokenInvalidError');
  }
}

export class RefreshRaceError extends AuthSessionError {
  constructor() {
    super('refresh token was already rotated', 'RefreshRaceError');
  }
}

/** `service/auth_session.go:33-42` `LoginSessionView`. */
export interface LoginSessionView {
  sid: string;
  current: boolean;
  login_method: string;
  ip: string;
  user_agent: string;
  created_at: number;
  last_active_at: number;
  expires_at: number;
}

/**
 * `service/auth_session.go:44-50` `AuthBundle`.
 *
 * `refreshToken` is the credential the browser keeps, and Go tags it
 * `json:"-"`. The port reproduces that with a non-enumerable property, so a
 * response body serialized from this object cannot carry it: only the code that
 * names the property reads it, which is `writeRefreshCookie` and the login
 * controller.
 */
export interface AuthBundle {
  access_token: string;
  token_type: string;
  access_expires_at: number;
  session: LoginSessionView;
  refreshToken: string;
}

/** What a caller must hand over for a session to be issued at all. */
export interface SessionContext {
  ip: string;
  userAgent: string;
}

export interface PreparedLoginSession {
  input: UserSessionInput;
  rawRefreshToken: string;
}

@Injectable()
export class AuthSessionService {
  constructor(
    private readonly database: DatabaseService,
    @Optional() env?: ServerEnv,
  ) {
    this.env = env ?? loadEnv();
  }

  private readonly env: ServerEnv;

  private get engine(): DatabaseEngine {
    return this.database.mainSource.engine;
  }

  /** `service/auth_session.go:52` `CreateLoginSession`. */
  createLoginSession(
    userId: number,
    loginMethod: string,
    context: SessionContext,
  ): Promise<AuthBundle> {
    return this.buildLoginSession(userId, 0, loginMethod, context);
  }

  /**
   * `service/auth_session.go:56` `CreateLoginSessionAtAuthVersion`. A ceremony
   * that already proved the credential states the version it proved it at; if
   * the account moved since, the session is not issued at all.
   */
  createLoginSessionAtAuthVersion(
    userId: number,
    expectedAuthVersion: number,
    loginMethod: string,
    context: SessionContext,
  ): Promise<AuthBundle> {
    if (expectedAuthVersion <= 0) return Promise.reject(new LoginSessionInvalidError());
    return this.buildLoginSession(userId, expectedAuthVersion, loginMethod, context);
  }

  prepareLoginSession(
    userId: number,
    expectedAuthVersion: number,
    loginMethod: string,
    context: SessionContext,
  ): PreparedLoginSession {
    if (userId <= 0 || expectedAuthVersion < 0) throw new LoginSessionInvalidError();
    const refreshSecret = generateRandomCharsKey(64);
    const sid = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    return {
      input: {
        sid,
        userId,
        userAuthVersion: expectedAuthVersion,
        refreshHash: hashRefreshSecret(refreshSecret),
        loginMethod: loginMethod.trim() === '' ? 'unknown' : loginMethod.trim(),
        ip: truncateAuthMetadata(context.ip, 64),
        userAgent: truncateAuthMetadata(context.userAgent, 512),
        expiresAt: now + Math.floor(LOGIN_SESSION_TTL_MS / 1000),
      },
      rawRefreshToken: `${sid}.${refreshSecret}`,
    };
  }

  /**
   * `service/auth_session.go:63` `createLoginSession`. The account lock, both
   * checks and the insert share one transaction, so a refused login leaves no
   * row and concurrent logins cannot over-issue. SQLite has no row lock; its
   * adapter serializes transactions on the connection, and a conflicting write
   * from another process fails the transaction rather than exceeding a cap.
   */
  private async buildLoginSession(
    userId: number,
    expectedAuthVersion: number,
    loginMethod: string,
    context: SessionContext,
  ): Promise<AuthBundle> {
    const prepared = this.prepareLoginSession(userId, expectedAuthVersion, loginMethod, context);
    const session = await this.database.main.$transaction(async (tx) => {
      if ((await lockForUpdate(tx, this.engine, 'users', 'id = ?', [userId])) === 0) {
        throw new UserNotFoundError();
      }
      const user = await getUserCache(tx, userId);
      if (!isUserEnabled(user) || user.authVersion <= 0) throw new LoginSessionInvalidError();
      if (expectedAuthVersion > 0 && user.authVersion !== expectedAuthVersion) {
        throw new LoginSessionRevokedError();
      }
      const now = Math.floor(Date.now() / 1000);
      const { security } = this.env;
      if (
        (await countActiveUserSessions(tx, userId, now)) >=
        security.userSessionActiveLimit
      ) {
        throw new UserSessionLimitError();
      }
      if (
        (await countUserSessionsCreatedSince(
          tx,
          userId,
          now - security.userSessionIssuanceWindowSeconds,
        )) >= security.userSessionIssuanceLimit
      ) {
        throw new UserSessionIssuanceLimitError();
      }
      return createUserSession(tx, {
        ...prepared.input,
        userAuthVersion: user.authVersion,
      });
    });
    // `model/user_session.go:136-140`: publish the snapshot only after the row commits.
    await publishCreatedUserSession(this.database.main, session);

    const bundle = await this.issueAuthBundle(session, prepared.rawRefreshToken, true).catch(
      async (error: unknown) => {
        // A session that cannot be given a token is dead weight: revoke it, then
        // report the failure, as Go does.
        await revokeUserSession(this.database.main, this.engine, userId, prepared.input.sid, 'token_issue_failed');
        throw error;
      },
    );
    return bundle;
  }

  /**
   * `service/auth_session.go:130` `ValidateLoginSession`, the check behind every
   * authenticated console request.
   *
   * The row is read through the same predicate the gateway uses, and then the
   * account is read again: a session that matches its own row but belongs to a
   * disabled user or a superseded auth version is not live.
   */
  async validateLoginSession(
    identity: AuthSessionIdentity,
  ): Promise<{ session: UserSessionRecord; user: UserBase }> {
    let session: UserSessionRecord;
    try {
      session = await getUserSessionCached(this.database.main, identity.sessionId);
    } catch (error) {
      if (error instanceof UserSessionInactiveError) throw new LoginSessionRevokedError();
      throw error;
    }
    const now = Math.floor(Date.now() / 1000);
    if (
      session.userId !== identity.userId ||
      session.status !== USER_SESSION_STATUS_ACTIVE ||
      session.revokedAt !== 0 ||
      session.expiresAt <= now ||
      session.version !== identity.sessionVersion ||
      session.userAuthVersion !== identity.userAuthVersion
    ) {
      throw new LoginSessionRevokedError();
    }
    const user = await getUserCache(this.database.main, identity.userId);
    if (!isUserEnabled(user) || user.authVersion !== identity.userAuthVersion) {
      throw new LoginSessionRevokedError();
    }
    return { session, user };
  }

  /**
   * `service/auth_session.go:154` `ValidateStepUpIdentity`: proof that whatever
   * is asking for a sensitive change is still live, by browser session or by a
   * scoped access token.
   */
  async validateStepUpIdentity(identity: AuthSessionIdentity): Promise<void> {
    if (identity.sessionId.startsWith(ACCESS_TOKEN_SESSION_PREFIX)) {
      await validateAccessTokenIdentity(this.database.main, this.engine, identity);
      return;
    }
    await this.validateLoginSession(identity);
  }

  /**
   * `service/auth_session.go:164` `ValidateSessionReference`, for a callback that
   * carries no access token and names a session the server already knows about.
   * The identity is assembled from the stored row and then validated by the same
   * function every other path uses, so this cannot authorise what a token could
   * not.
   */
  async validateSessionReference(userId: number, sid: string): Promise<AuthSessionIdentity> {
    if (userId <= 0 || sid.trim() === '') throw new LoginSessionInvalidError();
    const session = await getUserSessionCached(this.database.main, sid);
    const identity: AuthSessionIdentity = {
      userId,
      sessionId: sid,
      userAuthVersion: session.userAuthVersion,
      sessionVersion: session.version,
    };
    await this.validateLoginSession(identity);
    return identity;
  }

  /**
   * `service/auth_session.go:189` `AdvanceCurrentSessionSecurity`: raise the
   * account's auth version, keep only this browser session alive at a new
   * session version, and hand back a replacement access token.
   */
  async advanceCurrentSessionSecurity(
    identity: AuthSessionIdentity,
    reason: string,
  ): Promise<AuthBundle | null> {
    const nextUserAuthVersion = await bumpUserAuthVersion(
      this.database.main,
      this.engine,
      identity.userId,
    );
    return this.advanceCurrentSessionToVersion(identity, nextUserAuthVersion, reason);
  }

  /**
   * `service/auth_session.go:200` `AdvanceCurrentSessionToUserVersion`, for a
   * change that bumped the auth version inside its own transaction (a password
   * change). The version is read from the account rather than invented, and a
   * move that is not actually forward is refused.
   */
  async advanceCurrentSessionToUserVersion(
    identity: AuthSessionIdentity,
    reason: string,
  ): Promise<AuthBundle | null> {
    const user = await getUserCache(this.database.main, identity.userId);
    if (!isUserEnabled(user) || user.authVersion <= identity.userAuthVersion) {
      throw new LoginSessionRevokedError();
    }
    return this.advanceCurrentSessionToVersion(identity, user.authVersion, reason);
  }

  /** `service/auth_session.go:211` `advanceCurrentSessionToVersion`. */
  private async advanceCurrentSessionToVersion(
    identity: AuthSessionIdentity,
    nextUserAuthVersion: number,
    reason: string,
  ): Promise<AuthBundle | null> {
    // A token-bound change has no browser session to keep, so every browser
    // session signs in again at the new auth version and the token stays valid.
    if (identity.sessionId.startsWith(ACCESS_TOKEN_SESSION_PREFIX)) {
      await revokeAllUserSessions(this.database.main, this.engine, identity.userId, reason);
      return null;
    }
    const session = await advanceUserSessionAuthVersion(
      this.database.main,
      this.engine,
      identity.userId,
      identity.sessionId,
      identity.sessionVersion,
      identity.userAuthVersion,
      nextUserAuthVersion,
    );
    await revokeOtherUserSessions(this.database.main, this.engine, identity.userId, identity.sessionId, reason);
    return this.issueAuthBundle(session, '', true);
  }

  /**
   * `service/auth_session.go:234` `RefreshLoginSession`.
   *
   * Go reads the account twice — once through the cache and once through
   * `GetSelfUserById` — before rotation. This port has no cache, but retains both
   * projections so the validated full user is the exact one the response needs.
   */
  async refreshLoginSession(
    rawRefreshToken: string,
    expectedSID: string,
    context: SessionContext,
  ): Promise<{ bundle: AuthBundle; user: SelfUser }> {
    const parts = splitRefreshToken(rawRefreshToken);
    if (!parts) throw new RefreshTokenInvalidError();
    const { sid, secret } = parts;
    const trimmedExpected = expectedSID.trim();
    if (trimmedExpected !== '' && trimmedExpected !== sid) throw new LoginSessionMismatchError();

    let session: UserSessionRecord;
    try {
      session = await getUserSessionCached(this.database.main, sid);
    } catch (error) {
      if (error instanceof UserSessionInactiveError) throw new LoginSessionRevokedError();
      throw new RefreshTokenInvalidError();
    }
    const now = Math.floor(Date.now() / 1000);
    if (
      session.status !== USER_SESSION_STATUS_ACTIVE ||
      session.revokedAt !== 0 ||
      session.expiresAt <= now
    ) {
      throw new LoginSessionRevokedError();
    }

    const cachedUser = await getUserCache(this.database.main, session.userId);
    const user = await getSelfUserById(this.database.main, session.userId);
    if (
      !isUserEnabled(cachedUser) ||
      !isUserEnabled(user) ||
      cachedUser.authVersion !== session.userAuthVersion ||
      user.auth_version !== session.userAuthVersion
    ) {
      // The account's security state moved: this session is not evidence of
      // anything, so revoke it rather than refresh it.
      await revokeUserSession(
        this.database.main,
        this.engine,
        session.userId,
        session.sid,
        'user_security_changed',
      );
      throw new LoginSessionRevokedError();
    }

    const nextSecret = deriveNextRefreshSecret(sid, secret);
    const presentedHash = hashRefreshSecret(secret);
    const nextHash = hashRefreshSecret(nextSecret);
    let rotated: UserSessionRecord;
    try {
      rotated = await rotateUserSessionRefresh(
        this.database.main,
        session.userId,
        sid,
        presentedHash,
        nextHash,
        now,
        REFRESH_PREVIOUS_TOKEN_WINDOW_MS,
      );
    } catch (error) {
      if (error instanceof UserSessionRefreshRaceError) {
        if (!hmacEqual(nextHash, error.session.refreshHash)) throw new RefreshRaceError();
        rotated = error.session;
      } else {
        if (
          error instanceof UserSessionRefreshReuseError ||
          error instanceof UserSessionInactiveError
        ) {
          throw new LoginSessionRevokedError();
        }
        if (error instanceof UserSessionRefreshInvalidError) throw new RefreshTokenInvalidError();
        throw error;
      }
    }

    rotated.ip = truncateAuthMetadata(context.ip, 64);
    rotated.userAgent = truncateAuthMetadata(context.userAgent, 512);
    return {
      bundle: await this.issueAuthBundle(rotated, `${sid}.${nextSecret}`, true),
      user,
    };
  }

  /**
   * `service/auth_session.go:296` `RevokeByRefreshToken`: logout for a client
   * that has only the HttpOnly cookie. A token that cannot be parsed revokes
   * nothing and reports success, because the caller wanted that session gone.
   */
  async revokeByRefreshToken(
    rawRefreshToken: string,
    expectedSID: string,
    reason: string,
  ): Promise<void> {
    const parts = splitRefreshToken(rawRefreshToken);
    if (!parts) return;
    const trimmedExpected = expectedSID.trim();
    if (trimmedExpected !== '' && trimmedExpected !== parts.sid) {
      throw new LoginSessionMismatchError();
    }
    await revokeUserSessionByRefreshHash(
      this.database.main,
      this.engine,
      parts.sid,
      hashRefreshSecret(parts.secret),
      reason,
    );
  }

  /** `service/auth_session.go:308` `RefreshTokenSID`. */
  refreshTokenSID(rawRefreshToken: string): { sid: string; ok: boolean } {
    const parts = splitRefreshToken(rawRefreshToken);
    return parts ? { sid: parts.sid, ok: true } : { sid: '', ok: false };
  }

  /** `service/auth_session.go:313` `ListLoginSessions`. */
  async listLoginSessions(userId: number, currentSID: string): Promise<LoginSessionView[]> {
    const now = Math.floor(Date.now() / 1000);
    const sessions = await listActiveUserSessions(this.database.main, userId, currentSID, now);
    return sessions.map((session) => sessionView(session, session.sid === currentSID));
  }

  /**
   * `service/auth_session.go:325` `WriteRefreshCookie`, plus the hint cookie.
   * The expiry rides the session's own deadline when the row is readable, so a
   * session revoked early is not kept in the browser until the default TTL.
   */
  async writeRefreshCookie(res: Response, rawToken: string): Promise<void> {
    let expiresAt = new Date(Date.now() + LOGIN_SESSION_TTL_MS);
    const parts = splitRefreshToken(rawToken);
    if (parts) {
      const session = await getUserSessionCached(this.database.main, parts.sid).catch(() => null);
      if (session && session.expiresAt > Math.floor(Date.now() / 1000)) {
        expiresAt = new Date(session.expiresAt * 1000);
      }
    }
    const maxAge = Math.max(Math.floor((expiresAt.getTime() - Date.now()) / 1000), 1);
    res.cookie(REFRESH_COOKIE_NAME, rawToken, this.cookieOptions(maxAge, expiresAt, true));
    this.writeSessionHintCookie(res, maxAge, expiresAt);
  }

  /** `service/auth_session.go:346` `ClearRefreshCookie`. */
  clearRefreshCookie(res: Response): void {
    res.cookie(REFRESH_COOKIE_NAME, '', this.cookieOptions(-1, EPOCH_COOKIE, true));
    this.clearSessionHintCookie(res);
  }

  /**
   * `service/auth_session.go:377` `writeSessionHintCookie`: a script-readable
   * marker with the refresh cookie's lifetime, so a cold page load can tell that
   * no login exists without spending a POST that is guaranteed to 401.
   *
   * The value is the constant "1" and names nobody. Authorization derives solely
   * from the HttpOnly refresh cookie and the access token, so forging this hint
   * buys the forger only the round trip it was meant to avoid.
   */
  private writeSessionHintCookie(res: Response, maxAge: number, expiresAt: Date): void {
    res.cookie(SESSION_HINT_COOKIE_NAME, SESSION_HINT_COOKIE_VALUE, {
      ...this.cookieOptions(maxAge, expiresAt, false),
      path: '/',
    });
  }

  private clearSessionHintCookie(res: Response): void {
    res.cookie(SESSION_HINT_COOKIE_NAME, '', {
      ...this.cookieOptions(-1, EPOCH_COOKIE, false),
      path: '/',
    });
  }

  private cookieOptions(maxAge: number, expiresAt: Date, httpOnly: boolean) {
    return {
      path: '/api/user/auth',
      maxAge,
      expires: expiresAt,
      httpOnly,
      secure: this.env.security.sessionCookieSecure,
      sameSite: 'strict' as const,
    };
  }

  /** `service/auth_session.go:403` `issueAuthBundle`. */
  async issueAuthBundle(
    session: UserSessionRecord,
    rawRefreshToken: string,
    current: boolean,
  ): Promise<AuthBundle> {
    const { token, expiresAt } = await issueAccessToken({
      userId: session.userId,
      sessionId: session.sid,
      userAuthVersion: session.userAuthVersion,
      sessionVersion: session.version,
    });
    const bundle: AuthBundle = {
      access_token: token,
      token_type: 'Bearer',
      access_expires_at: expiresAt,
      session: sessionView(session, current),
      refreshToken: '',
    };
    Object.defineProperty(bundle, 'refreshToken', {
      value: rawRefreshToken,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    return bundle;
  }
}

/**
 * `service/auth_session.go:436` `splitRefreshToken`: `<uuid>.<secret>`, with no
 * second dot in the secret. The id must parse as a UUID, which is what stops an
 * attacker picking a session id out of another format.
 */
function splitRefreshToken(raw: string): { sid: string; secret: string } | null {
  const separator = raw.trim().indexOf('.');
  if (separator <= 0) return null;
  const sid = raw.trim().slice(0, separator);
  const secret = raw.trim().slice(separator + 1);
  if (secret === '' || secret.includes('.') || !isUuid(sid)) return null;
  return { sid, secret };
}

/** Go's `uuid.Parse` accepts the 36-character dashed and 32-character flat forms. */
function isUuid(value: string): boolean {
  return /^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/.test(
    value,
  );
}

/**
 * `service/auth_session.go:447` `hashRefreshSecret`: the only form of the
 * browser's secret that reaches storage.
 */
function hashRefreshSecret(secret: string): string {
  return generateHMACWithKey(authSigningKey('refresh'), secret);
}

/**
 * `service/auth_session.go:451` `deriveNextRefreshSecret`: a deterministic chain
 * rather than a fresh draw, so only the compare-and-swap winner can name the
 * successor stored for the presented secret.
 */
function deriveNextRefreshSecret(sid: string, currentSecret: string): string {
  return generateHMACWithKey(authSigningKey('refresh-rotate'), `${sid}.${currentSecret}`);
}

/**
 * `service/auth_session.go:455` `truncateAuthMetadata`. Go truncates by bytes and
 * this truncates by characters, so a non-ASCII user agent can be cut at a
 * different point; nothing reads these columns back as anything but text.
 */
function truncateAuthMetadata(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

/** `service/auth_session.go:423` `sessionView`. */
function sessionView(session: UserSessionRecord, current: boolean): LoginSessionView {
  return {
    sid: session.sid,
    current,
    login_method: session.loginMethod,
    ip: session.ip,
    user_agent: session.userAgent,
    created_at: session.createdAt,
    last_active_at: session.lastActiveAt,
    expires_at: session.expiresAt,
  };
}

/**
 * `service/auth_session.go:463` `authSessionErrorCode`: the status and machine
 * code the console maps each failure onto. The message a client receives is
 * derived from the code, never from the error text, so nothing about the stored
 * digest or the reason an account was revoked leaks into a response.
 *
 * The table is Go's, including what it leaves out: a `model.ErrUserSessionInactive`
 * or a missing row is not listed, so a stale session reaching one of the advance
 * paths surfaces as a 500 rather than a 401. Anything this port mapped
 * differently would change what an operator sees on a misbehaving client.
 */
export function authSessionErrorCode(error: unknown): { status: number; code: string } {
  if (error instanceof UserSessionLimitError) return { status: 409, code: 'AUTH_SESSION_LIMIT' };
  if (error instanceof UserSessionIssuanceLimitError) {
    return { status: 429, code: 'AUTH_SESSION_ISSUANCE_LIMIT' };
  }
  if (error instanceof LoginSessionMismatchError) {
    return { status: 409, code: 'AUTH_SESSION_MISMATCH' };
  }
  if (error instanceof RefreshRaceError) {
    return { status: 409, code: 'AUTH_REFRESH_RACE' };
  }
  if (error instanceof LoginSessionRevokedError) {
    return { status: 401, code: 'AUTH_SESSION_REVOKED' };
  }
  if (error instanceof AuthTokenExpiredError) return { status: 401, code: 'AUTH_TOKEN_EXPIRED' };
  if (error instanceof RefreshTokenInvalidError || error instanceof AuthTokenInvalidError) {
    return { status: 401, code: 'AUTH_UNAUTHORIZED' };
  }
  return { status: 500, code: 'AUTH_INTERNAL_ERROR' };
}

/**
 * `service/auth_session.go:490` `FormatAuthError`, the audit line. Go formats the
 * sentinel error text only; none of those messages ever contains a secret, and
 * this port keeps that property by passing no value other than the error.
 */
export function formatAuthError(error: unknown): string {
  if (!error) return '';
  return `authentication failed: ${(error as Error).message}`;
}
