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
 * The auth-session controller and the password half of the user controller:
 * the HTTP edge of browser authentication — login, refresh, logout, and the
 * "where am I signed in" list a user manages.
 *
 * The response bodies, status codes and stable `AUTH_*` codes are those of the
 * original implementation, because
 * the shipped console branches on the code rather than the text. What the OWASP
 * session rules add on top of that, and where it lives here:
 *
 * - Every response that touches session state is `no-store`, so a proxy or a
 *   back/forward cache cannot replay an access token or a session list.
 * - The refresh credential is read only from the HttpOnly cookie; it is never
 *   echoed into a body, a log line, or an error. `AuthBundle.refreshToken` is
 *   non-enumerable precisely so a serialized response cannot carry it.
 * - `X-Auth-Session`, when the console sends it, is a *constraint*: a refresh or
 *   a logout that names a session the cookie does not belong to is refused with
 *   `AUTH_SESSION_MISMATCH` rather than silently acting on the other session.
 * - Logout answers success when there is nothing to revoke. A failed logout that
 * reports an error teaches an attacker which cookies are live; the original implementation's answer is
 *   "you are logged out" and this port keeps it.
 * - Session management routes require a *live browser session*: any other
 *   credential gets 403 `AUTH_SESSION_REQUIRED` and cannot list, revoke or
 *   rotate anything.
 *
 * Not ported with these routes: the persistent `audit_logs` writer and the
 * Passkey ceremonies. TOTP and backup-code login verification are enforced by
 * the server before a session is created. Success and failure events are still
 * emitted as secret-free system logs correlated by the request id.
 */

import { Controller, Delete, Get, Optional, Param, Post, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';

import { MAX_ACCOUNT_PASSWORD_LENGTH } from '../common/account-password';
import { apiErrorT, apiSuccess } from '../common/api-response';
import { validatePasswordAndHash } from '../common/crypto';
import { logText } from '../common/log-text';
import {
  PasswordEncryptionError,
  decryptPassword,
  passwordEncryptionPublicKey,
} from '../common/password-crypto';
import { REQUEST_ID_KEY } from '../common/request-id';
import { sysError } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { readCookie } from '../http/cookie';
import { getSessionAuthIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import {
  getPasswordLoginUser,
  isPasswordLoginEnabled,
  isUserEnabled,
} from '../model/user';
import {
  revokeOtherUserSessions,
  revokeUserSession,
} from '../model/user-session';
import {
  AuthSessionService,
  LoginSessionMismatchError,
  LoginSessionRevokedError,
  REFRESH_COOKIE_NAME,
  RefreshTokenInvalidError,
  authSessionErrorCode,
} from '../service/auth-session';
import { AuthorizationService } from '../service/authorization';
import { parseAccessToken } from '../service/auth-token';
import {
  ProofMethodMismatchError,
  VERIFICATION_METHOD_2FA,
  LoginVerificationService,
  loginVerificationErrorCode,
} from '../service/login-verification';
import {
  completeLoginResponse,
  recordLoginAudit,
  writeAuthSessionError,
  writeSecurityOperationError,
} from './auth-response';
import { buildSelfUserData } from './self-user';

/** `controller.dashboardBearer`: the strict two-field form logout uses. */
function dashboardBearer(header: string | undefined): { value: string; ok: boolean } {
  const parts = (header ?? '').trim().split(/\s+/).filter((part) => part !== '');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer' || parts[1] === '') {
    return { value: '', ok: false };
  }
  return { value: parts[1], ok: true };
}

/** A repeated header is read as its first value, which is the original implementation's single-value read. */
function headerText(value: string | string[] | undefined): string {
  if (value === undefined) return '';
  return Array.isArray(value) ? value[0] : value;
}

/**
 * `controller.requireBrowserSession`. A handler that manages sessions cannot run
 * for a credential that has no session; the check is the server's, and the 403
 * body is the one the console maps to "sign in again".
 */
function requireBrowserSession(res: Response): { userId: number; sessionId: string } | null {
  const identity = getSessionAuthIdentity(res);
  if (!identity) {
    res.status(403).json({
      success: false,
      code: 'AUTH_SESSION_REQUIRED',
      message: 'a dashboard login session is required',
    });
    return null;
  }
  return { userId: identity.userId, sessionId: identity.sessionId };
}

const LOGIN_CREDENTIALS_ERROR = 'Username or password is incorrect, or user has been banned';
const MAX_LOGIN_IDENTIFIER_BYTES = 256;
const MAX_LOGIN_PASSWORD_BYTES = MAX_ACCOUNT_PASSWORD_LENGTH * 4;
const MAX_LOGIN_CIPHERTEXT_CHARS = 4096;
const LOGIN_ENCRYPTION_KEY_ID = /^[0-9a-f]{32}$/;

/**
 * A fixed, valid Argon2id verifier for the missing-account path. It is public,
 * contains no account data, and its result is deliberately ignored: the work is
 * performed only so a nonexistent username does not skip the memory-hard KDF.
 */
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$zIz9WEFcbOhQvGMuarQ7AQ$NHePSpXx1m7FDqvm8rGUjLeT47oXbbQkzDIkX5CdNCU';

@Controller('api/user')
export class AuthSessionController {
  private readonly env: ServerEnv;

  constructor(
    private readonly authSession: AuthSessionService,
    private readonly loginVerification: LoginVerificationService,
    private readonly database: DatabaseService,
    private readonly authorization: AuthorizationService,
    @Optional() env?: ServerEnv,
  ) {
    this.env = env ?? loadEnv();
  }

  /** `controller.GetPasswordEncryptionKey` — `GET /api/user/login/encryption-key`. */
  @Get('login/encryption-key')
  getPasswordEncryptionKey(@Res() res: Response): void {
    setAuthNoStore(res);
    if (!this.env.database.passwordLoginEncryptionEnabled) {
      apiSuccess(res, { enabled: false });
      return;
    }
    const key = passwordEncryptionPublicKey();
    if (key.keyId === '' || key.publicKeyPem === '') {
      apiErrorT(res, 'Database error, please contact the administrator');
      return;
    }
    apiSuccess(res, {
      enabled: true,
      kid: key.keyId,
      public_key: key.publicKeyPem,
    });
  }

  /**
   * `controller.Login` — `POST /api/user/login`, implemented natively in Nest.
   *
   * ASVS 5.0.0 V2.2.1/V2.2.2: all type and size checks run here on the server,
   * before decryption or a KDF. V3.5.1/V3.5.2: only JSON is accepted, so a
   * cross-site form cannot submit credentials without a CORS preflight.
   * V6.2.8/V6.3.8: the password is neither trimmed nor case-folded, and missing,
   * disabled and wrong-password accounts receive the same status/body.
   * V7.2.4/V16.3.1: only a verified credential gets a new session; both outcomes
   * are audited without credentials or bearer tokens.
   */
  @Post('login')
  async login(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      if (!req.is('application/json')) {
        recordLoginAudit(req, res, false);
        res.status(415).json({
          success: false,
          code: 'AUTH_UNSUPPORTED_MEDIA_TYPE',
          message: 'Unsupported Media Type',
        });
        return;
      }
      if (!(await isPasswordLoginEnabled(this.database.main))) {
        recordLoginAudit(req, res, false);
        apiErrorT(res, 'Password login has been disabled by administrator');
        return;
      }

      const raw = req.body as unknown;
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        recordLoginAudit(req, res, false);
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      const body = raw as Record<string, unknown>;
      const fields = ['username', 'password', 'password_encrypted', 'encryption_key_id'] as const;
      for (const field of fields) {
        const value = body[field];
        if (value !== undefined && value !== null && typeof value !== 'string') {
          recordLoginAudit(req, res, false);
          apiErrorT(res, 'Invalid parameters');
          return;
        }
      }
      const username = typeof body.username === 'string' ? body.username : '';
      let password = typeof body.password === 'string' ? body.password : '';
      const encryptedPassword =
        typeof body.password_encrypted === 'string' ? body.password_encrypted : '';
      const encryptionKeyId =
        typeof body.encryption_key_id === 'string' ? body.encryption_key_id : '';
      const encrypted = this.env.database.passwordLoginEncryptionEnabled;

      if (encrypted) {
        if (
          encryptedPassword === '' ||
          !LOGIN_ENCRYPTION_KEY_ID.test(encryptionKeyId) ||
          encryptedPassword.length > MAX_LOGIN_CIPHERTEXT_CHARS
        ) {
          recordLoginAudit(req, res, false);
          apiErrorT(res, 'Invalid parameters');
          return;
        }
        try {
          password = decryptPassword(encryptedPassword, encryptionKeyId);
        } catch (error) {
          if (!(error instanceof PasswordEncryptionError)) throw error;
          recordLoginAudit(req, res, false);
          apiErrorT(res, LOGIN_CREDENTIALS_ERROR);
          return;
        }
      }

      const identifier = username.trim();
      if (
        identifier === '' ||
        password === '' ||
        Buffer.byteLength(identifier, 'utf8') > MAX_LOGIN_IDENTIFIER_BYTES ||
        Buffer.byteLength(password, 'utf8') > MAX_LOGIN_PASSWORD_BYTES
      ) {
        recordLoginAudit(req, res, false);
        apiErrorT(res, 'Invalid parameters');
        return;
      }

      const user = await getPasswordLoginUser(this.database.main, identifier);
      const passwordMatches = user !== null && user.password !== ''
        ? await validatePasswordAndHash(password, user.password)
        : await validatePasswordAndHash(password, DUMMY_PASSWORD_HASH).then(() => false);
      if (
        !passwordMatches ||
        user === null ||
        !isUserEnabled(user) ||
        user.authVersion <= 0
      ) {
        recordLoginAudit(req, res, false);
        apiErrorT(res, LOGIN_CREDENTIALS_ERROR);
        return;
      }

      const challenge = await this.loginVerification.startLoginVerification(user, 'password');
      if (challenge !== null) {
        apiSuccess(res, challenge);
        return;
      }

      const bundle = await this.authSession.createLoginSessionAtAuthVersion(
        user.id,
        user.authVersion,
        'password',
        { ip: req.ip ?? '', userAgent: headerText(req.headers['user-agent']) },
      );
      const identity = await completeLoginResponse(this.database, this.authSession, this.authorization, res, bundle);
      recordLoginAudit(req, res, true, identity.userId);
    } catch (error) {
      recordLoginAudit(req, res, false);
      const { status } = authSessionErrorCode(error);
      if (status !== 500 || loginVerificationErrorCode(error) !== null) {
        writeSecurityOperationError(req, res, error);
        return;
      }
      sysError(logText(
        'login internal error (request_id=%s error_type=%s)',
        this.loginRequestId(res),
        error instanceof Error ? error.name : 'unknown',
      ));
      apiErrorT(res, 'Database error, please contact the administrator');
    }
  }

  @Post('login/verify')
  async verifyLogin(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.verifyLoginRequest(req, res);
  }

  @Post('login/2fa')
  async verifyLoginWith2FA(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.verifyLoginRequest(req, res);
  }

  private async verifyLoginRequest(req: Request, res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      if (!req.is('application/json')) {
        recordLoginAudit(req, res, false);
        res.status(415).json({
          success: false,
          code: 'AUTH_UNSUPPORTED_MEDIA_TYPE',
          message: 'Unsupported Media Type',
        });
        return;
      }
      const raw = req.body as unknown;
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      const body = raw as Record<string, unknown>;
      for (const field of ['flow_token', 'method', 'code']) {
        if (body[field] !== undefined && typeof body[field] !== 'string') {
          apiErrorT(res, 'Invalid parameters');
          return;
        }
      }
      const flowToken = typeof body.flow_token === 'string' ? body.flow_token : '';
      const code = typeof body.code === 'string' ? body.code : '';
      const method = typeof body.method === 'string' && body.method !== ''
        ? body.method
        : VERIFICATION_METHOD_2FA;
      if (flowToken === '' || code === '') {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      if (method !== VERIFICATION_METHOD_2FA) throw new ProofMethodMismatchError();
      const bundle = await this.loginVerification.verifyLoginCode(
        flowToken,
        code,
        { ip: req.ip ?? '', userAgent: headerText(req.headers['user-agent']) },
      );
      const identity = await completeLoginResponse(this.database, this.authSession, this.authorization, res, bundle);
      recordLoginAudit(req, res, true, identity.userId);
    } catch (error) {
      recordLoginAudit(req, res, false);
      writeSecurityOperationError(req, res, error);
    }
  }

  /** `controller.RefreshAuth` — `POST /api/user/auth/refresh`. */
  @Post('auth/refresh')
  async refreshAuth(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const cookie = readCookie(req, REFRESH_COOKIE_NAME);
    if (!cookie.ok || cookie.value === '') {
      this.authSession.clearRefreshCookie(res);
      writeAuthSessionError(req, res, new RefreshTokenInvalidError());
      return;
    }
    try {
      const { bundle, user } = await this.authSession.refreshLoginSession(
        cookie.value,
        headerText(req.headers['x-auth-session']),
        { ip: req.ip ?? '', userAgent: headerText(req.headers['user-agent']) },
      );
      await this.authSession.writeRefreshCookie(res, bundle.refreshToken);
      res.status(200).json({
        success: true,
        message: '',
        data: {
          access_token: bundle.access_token,
          token_type: bundle.token_type,
          access_expires_at: bundle.access_expires_at,
          user: buildSelfUserData(user, user.role, this.authorization.capabilities(user.id, user.role)),
          session: bundle.session,
        },
      });
    } catch (error) {
      if (error instanceof RefreshTokenInvalidError || error instanceof LoginSessionRevokedError) {
        this.authSession.clearRefreshCookie(res);
      }
      writeAuthSessionError(req, res, error);
    }
  }

  /**
   * `controller.AuthLogout` — `POST /api/user/auth/logout`.
   *
   * Three entry paths, in the original implementation's order: a cookie whose session id contradicts
   * `X-Auth-Session` is refused before anything is revoked; a verifiable access
   * token revokes by session id and clears the cookie only when the cookie names
   * that same session; otherwise the cookie alone revokes its own session.
   */
  @Post('auth/logout')
  async authLogout(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const expectedSID = headerText(req.headers['x-auth-session']).trim();
    const cookie = readCookie(req, REFRESH_COOKIE_NAME);
    const rawRefreshToken = cookie.value;
    const cookieSID = cookie.ok
      ? this.authSession.refreshTokenSID(rawRefreshToken)
      : { sid: '', ok: false };
    if (expectedSID !== '' && cookie.ok && cookieSID.ok && cookieSID.sid !== expectedSID) {
      writeAuthSessionError(req, res, new LoginSessionMismatchError());
      return;
    }

    const bearer = dashboardBearer(headerText(req.headers['authorization']));
    if (bearer.ok) {
      // The original implementation reaches `model.RevokeUserSession` only when the token verifies; an
      // unverifiable value falls through to the cookie path, which is the same
      // answer an anonymous logout gets.
      let identity: Awaited<ReturnType<typeof parseAccessToken>> | null = null;
      try {
        identity = await parseAccessToken(bearer.value);
      } catch {
        identity = null;
      }
      if (identity) {
        if (expectedSID !== '' && expectedSID !== identity.sessionId) {
          writeAuthSessionError(req, res, new LoginSessionMismatchError());
          return;
        }
        try {
          await revokeUserSession(this.database.main, this.engine, identity.userId, identity.sessionId, 'logout');
        } catch (error) {
          writeAuthSessionError(req, res, error);
          return;
        }
        let cookieCleared = false;
        if (cookie.ok && cookieSID.ok && cookieSID.sid === identity.sessionId) {
          try {
            await this.authSession.revokeByRefreshToken(rawRefreshToken, identity.sessionId, 'logout');
          } catch (error) {
            writeAuthSessionError(req, res, error);
            return;
          }
          this.authSession.clearRefreshCookie(res);
          cookieCleared = true;
        }
        res.status(200).json({
          success: true,
          message: '',
          data: { revoked_sid: identity.sessionId, cookie_cleared: cookieCleared },
        });
        return;
      }
    }

    if (!cookie.ok || rawRefreshToken === '') {
      this.authSession.clearRefreshCookie(res);
      res.status(200).json({ success: true, message: '' });
      return;
    }
    try {
      await this.authSession.revokeByRefreshToken(rawRefreshToken, expectedSID, 'logout');
    } catch (error) {
      writeAuthSessionError(req, res, error);
      return;
    }
    this.authSession.clearRefreshCookie(res);
    res.status(200).json({ success: true, message: '' });
  }

  /** `controller.GetLoginSessions` — `GET /api/user/sessions`. */
  @Get('sessions')
  async getLoginSessions(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = requireBrowserSession(res);
    if (!identity) return;
    try {
      const sessions = await this.authSession.listLoginSessions(identity.userId, identity.sessionId);
      res.status(200).json({ success: true, message: '', data: sessions });
    } catch (error) {
      writeAuthSessionError(req, res, error);
    }
  }

  /**
   * `controller.DeleteLoginSession` — `DELETE /api/user/sessions/:sid`.
   *
   * Revoking the current session is a legitimate answer and is reported as
   * success with `current: true`; a row that is not there, or already dead, is
   * 404 rather than a silent 200, because the console is showing a list it just
   * failed to change.
   */
  @Delete('sessions/:sid')
  async deleteLoginSession(
    @Req() req: Request,
    @Res() res: Response,
    @Param('sid') sid: string,
  ): Promise<void> {
    const identity = requireBrowserSession(res);
    if (!identity) return;
    const trimmed = (sid ?? '').trim();
    if (trimmed === '') {
      res
        .status(400)
        .json({ success: false, code: 'AUTH_SESSION_ID_REQUIRED', message: 'session id is required' });
      return;
    }
    let revoked: boolean;
    try {
      revoked = await revokeUserSession(this.database.main, this.engine, identity.userId, trimmed, 'user_revoked');
    } catch (error) {
      writeAuthSessionError(req, res, error);
      return;
    }
    if (!revoked) {
      res.status(404).json({ success: false, code: 'AUTH_SESSION_NOT_FOUND', message: 'session not found' });
      return;
    }
    const cookie = readCookie(req, REFRESH_COOKIE_NAME);
    if (cookie.ok) {
      const cookieSID = this.authSession.refreshTokenSID(cookie.value);
      if (cookieSID.ok && cookieSID.sid === trimmed) this.authSession.clearRefreshCookie(res);
    }
    res.status(200).json({
      success: true,
      message: '',
      data: { revoked_sid: trimmed, current: trimmed === identity.sessionId },
    });
  }

  /** `controller.RevokeOtherLoginSessions` — `POST /api/user/sessions/revoke-others`. */
  @Post('sessions/revoke-others')
  async revokeOtherLoginSessions(@Req() req: Request, @Res() res: Response): Promise<void> {
    const identity = requireBrowserSession(res);
    if (!identity) return;
    try {
      const count = await revokeOtherUserSessions(
        this.database.main,
        this.engine,
        identity.userId,
        identity.sessionId,
        'user_revoked_others',
      );
      res.status(200).json({ success: true, message: '', data: { revoked_count: count } });
    } catch (error) {
      writeAuthSessionError(req, res, error);
    }
  }

  private loginRequestId(res: Response): string {
    const requestId = res.locals[REQUEST_ID_KEY];
    return typeof requestId === 'string' ? requestId : '';
  }

  private get engine() {
    return this.database.mainSource.engine;
  }
}
