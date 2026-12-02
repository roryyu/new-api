/**
 * The `POST /api/user/auth/logout` contract of `controller.AuthLogout`
 * (`controller/auth_session.go:47`), asserted at the handler boundary because the
 * answer a logout gives is what tells a browser whether its credential is gone.
 *
 * The cases that matter are the ones an attacker or a confused console can produce:
 * a `X-Auth-Session` that contradicts the cookie, an access token whose session is
 * not the cookie's, an unverifiable token, and a cookie that no longer decodes.
 * No case asserts message text — the console branches on `code`.
 */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';

jest.mock('../service/auth-token', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../service/auth-token');
  return { ...actual, parseAccessToken: jest.fn() };
});
jest.mock('../model/user-session', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../model/user-session');
  return { ...actual, revokeUserSession: jest.fn() };
});

import { revokeUserSession } from '../model/user-session';
import { REFRESH_COOKIE_NAME, LoginSessionRevokedError, RefreshTokenInvalidError } from '../service/auth-session';
import { parseAccessToken } from '../service/auth-token';
import { AuthSessionController } from './auth-session';

interface Stub {
  /** What the stub decodes out of the refresh cookie. */
  sidFor?: (token: string) => { sid: string; ok: boolean };
  revokeError?: unknown;
}

interface Harness {
  controller: AuthSessionController;
  res: {
    statusCode: number;
    body: unknown;
    headers: Record<string, string>;
    cookies: string[];
    locals: Record<string, unknown>;
    setHeader(name: string, value: string): unknown;
    header(name: string, value: string): unknown;
    cookie(name: string, value: string, options?: unknown): unknown;
    status(code: number): unknown;
    json(body: unknown): unknown;
  };
  revokeByRefreshToken: jest.Mock;
}

function build(stub: Stub = {}): Harness {
  const revokeByRefreshToken = jest.fn(async () => {
    if (stub.revokeError !== undefined) throw stub.revokeError;
  });
  const authSession = {
    refreshTokenSID: (token: string) => stub.sidFor?.(token) ?? { sid: '', ok: false },
    revokeByRefreshToken,
    clearRefreshCookie: (res: { cookie(name: string, value: string, options?: unknown): unknown }) => {
      res.cookie(REFRESH_COOKIE_NAME, '', { path: '/' });
    },
  };
  const res: Harness['res'] = {
    statusCode: 0,
    body: undefined,
    headers: {},
    cookies: [],
    locals: {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = String(value);
      return this;
    },
    header(name, value) {
      return this.setHeader(name, value);
    },
    cookie(name, value) {
      this.cookies.push(`${name}=${value}`);
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const controller = new AuthSessionController(
    authSession as never,
    {} as never,
    { main: {}, mainSource: { engine: 'sqlite' } } as never,
    {} as never,
  );
  return { controller, res, revokeByRefreshToken };
}

function request(cookies: Record<string, string>, headers: Record<string, string> = {}): Request {
  const pairs = Object.entries(cookies).map(([name, value]) => `${name}=${value}`);
  return {
    method: 'POST',
    path: '/api/user/auth/logout',
    body: {},
    headers: { ...headers, ...(pairs.length > 0 ? { cookie: pairs.join('; ') } : {}) },
  } as unknown as Request;
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('POST /api/user/auth/logout', () => {
  it('reports success and clears the cookie when there is no session to revoke', async () => {
    const { controller, res, revokeByRefreshToken } = build();
    await controller.authLogout(request({}), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, message: '' });
    expect(res.cookies).toEqual([`${REFRESH_COOKIE_NAME}=`]);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(revokeByRefreshToken).not.toHaveBeenCalled();
  });

  it('revokes the cookie session and then clears the cookie', async () => {
    const { controller, res, revokeByRefreshToken } = build({ sidFor: () => ({ sid: 'sid-a', ok: true }) });
    await controller.authLogout(request({ [REFRESH_COOKIE_NAME]: 'token-a' }), res as unknown as Response);
    expect(revokeByRefreshToken.mock.calls[0]).toEqual(['token-a', '', 'logout']);
    expect(res.statusCode).toBe(200);
    expect(res.cookies).toEqual([`${REFRESH_COOKIE_NAME}=`]);
  });

  it('refuses a session hint that contradicts the cookie before revoking anything', async () => {
    const { controller, res, revokeByRefreshToken } = build({ sidFor: () => ({ sid: 'sid-a', ok: true }) });
    await controller.authLogout(
      request({ [REFRESH_COOKIE_NAME]: 'token-a' }, { 'x-auth-session': 'sid-b' }),
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(409);
    expect((res.body as { code: string }).code).toBe('AUTH_SESSION_MISMATCH');
    expect(res.cookies).toEqual([]);
    expect(revokeByRefreshToken).not.toHaveBeenCalled();
    expect(revokeUserSession).not.toHaveBeenCalled();
  });

  it('answers an undecodable cookie as an authentication failure and keeps it', async () => {
    const { controller, res } = build({
      sidFor: () => ({ sid: '', ok: false }),
      revokeError: new RefreshTokenInvalidError(),
    });
    await controller.authLogout(request({ [REFRESH_COOKIE_NAME]: 'garbage' }), res as unknown as Response);
    expect(res.statusCode).toBe(401);
    expect((res.body as { code: string }).code).toBe('AUTH_UNAUTHORIZED');
    expect(res.cookies).toEqual([]);
  });

  it('answers a revoked session as expired without clearing the credential', async () => {
    const { controller, res } = build({
      sidFor: () => ({ sid: 'sid-a', ok: true }),
      revokeError: new LoginSessionRevokedError(),
    });
    await controller.authLogout(request({ [REFRESH_COOKIE_NAME]: 'token-a' }), res as unknown as Response);
    expect(res.statusCode).toBe(401);
    expect((res.body as { code: string }).code).toBe('AUTH_SESSION_REVOKED');
    expect(res.cookies).toEqual([]);
  });

  it('revokes by the access token and clears the cookie only when it names that session', async () => {
    jest.mocked(revokeUserSession).mockResolvedValue(true);
    jest.mocked(parseAccessToken).mockResolvedValue({ userId: 7, sessionId: 'sid-a' } as never);

    const same = build({ sidFor: () => ({ sid: 'sid-a', ok: true }) });
    await same.controller.authLogout(
      request({ [REFRESH_COOKIE_NAME]: 'token-a' }, { authorization: 'Bearer at-1' }),
      same.res as unknown as Response,
    );
    expect(revokeUserSession).toHaveBeenCalledWith(expect.anything(), 'sqlite', 7, 'sid-a', 'logout');
    expect(same.res.statusCode).toBe(200);
    expect(same.res.body).toEqual({
      success: true,
      message: '',
      data: { revoked_sid: 'sid-a', cookie_cleared: true },
    });
    expect(same.res.cookies).toEqual([`${REFRESH_COOKIE_NAME}=`]);

    const other = build({ sidFor: () => ({ sid: 'sid-z', ok: true }) });
    await other.controller.authLogout(
      request({ [REFRESH_COOKIE_NAME]: 'token-z' }, { authorization: 'Bearer at-1' }),
      other.res as unknown as Response,
    );
    expect(other.revokeByRefreshToken).not.toHaveBeenCalled();
    expect(other.res.body).toEqual({
      success: true,
      message: '',
      data: { revoked_sid: 'sid-a', cookie_cleared: false },
    });
    expect(other.res.cookies).toEqual([]);
  });

  it('falls through to the cookie path when the bearer token does not verify', async () => {
    jest.mocked(parseAccessToken).mockRejectedValue(new RefreshTokenInvalidError());
    const { controller, res, revokeByRefreshToken } = build({ sidFor: () => ({ sid: 'sid-a', ok: true }) });
    await controller.authLogout(
      request({ [REFRESH_COOKIE_NAME]: 'token-a' }, { authorization: 'Bearer junk' }),
      res as unknown as Response,
    );
    expect(revokeUserSession).not.toHaveBeenCalled();
    expect(revokeByRefreshToken).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.cookies).toEqual([`${REFRESH_COOKIE_NAME}=`]);
  });
});
