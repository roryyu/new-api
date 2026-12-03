/**
 * The dashboard authentication error funnel of
 * (`writeDashboardAuthError`, `TryUserAuth`, `setDashboardAuthContext`), asserted at
 * the middleware boundary because the answer a rejected credential gets is part of
 * the authentication contract: https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
 *
 * These cases exist because a lookup error that rejects instead of being recorded
 * escaped the map and answered 500 where the original implementation answers 401, and because an optional
 * (`TryUserAuth`) request must degrade to anonymous rather than fail.
 */

import { describe, expect, it, jest } from '@jest/globals';
import type { NextFunction, Request, Response } from 'express';

import { UserNotFoundError } from '../model/user';
import { UserSessionNotFoundError } from '../model/user-session';
import { AccessTokenExpiredError, LegacyAccessTokenRetiredError } from '../model/user-access-token';
import type { AccessTokenLookup } from '../service/access-token';
import { AuthTokenExpiredError, AuthTokenInvalidError } from '../service/auth-token';
import { LoginSessionRevokedError } from '../service/auth-session';
import type { UserBase } from '../model/user';
import {
  AUTH_VERSION_VALUE,
  classifyDashboardCredential,
  createAuthMiddleware,
  createTryUserAuthMiddleware,
  writeDashboardAuthError,
} from './dashboard-auth';

interface FakeRes {
  statusCode: number;
  body: Record<string, unknown> | null;
  headers: Record<string, string>;
  locals: Record<string, unknown>;
  status(code: number): FakeRes;
  json(body: Record<string, unknown>): FakeRes;
  setHeader(name: string, value: string): void;
}

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 0,
    body: null,
    headers: {},
    locals: {},
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: Record<string, unknown>) {
      res.body = body;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
    },
  };
  return res;
}

function fakeRequest(authorization: string, path = '/api/user/self'): Request {
  return { headers: { authorization }, method: 'GET', path } as unknown as Request;
}

function userStub(overrides: Partial<UserBase> = {}): UserBase {
  return {
    id: 7,
    username: 'alice',
    role: 1,
    group: 'default',
    quota: 0,
    status: 1,
    email: '',
    setting: '',
    authVersion: 1,
    ...overrides,
  } as unknown as UserBase;
}

/** Services whose only job here is to resolve or reject the credential lookup. */
function services(lookup: (raw: string) => Promise<AccessTokenLookup>) {
  return {
    authSession: { validateLoginSession: jest.fn() } as never,
    accessTokens: { lookup, touch: jest.fn() } as never,
  };
}

function lookupOf(overrides: Partial<AccessTokenLookup>): AccessTokenLookup {
  return { ref: 'ref', legacy: false, token: null, user: null, error: null, ...overrides };
}

describe('dashboard authentication error funnel', () => {
  it.each([
    ['AccessTokenExpiredError', new AccessTokenExpiredError(), 401, 'ACCESS_TOKEN_EXPIRED'],
    ['LegacyAccessTokenRetiredError', new LegacyAccessTokenRetiredError(), 401, 'ACCESS_TOKEN_LEGACY_RETIRED'],
    ['AuthTokenExpiredError', new AuthTokenExpiredError(), 401, 'AUTH_TOKEN_EXPIRED'],
    ['LoginSessionRevokedError', new LoginSessionRevokedError(), 401, 'AUTH_SESSION_REVOKED'],
    ['UserNotFoundError', new UserNotFoundError(), 401, 'AUTH_SESSION_REVOKED'],
    ['UserSessionNotFoundError', new UserSessionNotFoundError(), 401, 'AUTH_SESSION_REVOKED'],
    ['AuthTokenInvalidError', new AuthTokenInvalidError(), 401, 'AUTH_UNAUTHORIZED'],
    ['a database failure', new Error('connection reset by peer'), 500, 'AUTH_INTERNAL_ERROR'],
  ])('maps %s to the expected status and code', (_name, error, status, code) => {
    const res = fakeRes();
    writeDashboardAuthError(res as unknown as Response, error);
    expect(res.statusCode).toBe(status);
    expect(res.body?.['code']).toBe(code);
    expect(res.body?.['success']).toBe(false);
  });

  it('records a rejected legacy lookup as an error instead of rejecting', async () => {
    const { authSession, accessTokens } = services(() => Promise.reject(new LegacyAccessTokenRetiredError()));
    const result = await classifyDashboardCredential(authSession, accessTokens, fakeRequest('legacy-value'), fakeRes() as unknown as Response);
    expect(result.kind).toBe('unmatched');
    expect(result.error).toBeInstanceOf(LegacyAccessTokenRetiredError);
  });

  it('answers a required route with 401, not 500, when the lookup rejects', async () => {
    const { authSession, accessTokens } = services(() => Promise.reject(new LegacyAccessTokenRetiredError()));
    const res = fakeRes();
    const next = jest.fn();
    createAuthMiddleware(authSession, accessTokens, 0)(fakeRequest('legacy-value'), res as unknown as Response, next as NextFunction);
    await new Promise((resolve) => setImmediate(resolve));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body?.['code']).toBe('ACCESS_TOKEN_LEGACY_RETIRED');
  });

  it('treats a retired legacy token as anonymous on an optional route', async () => {
    const { authSession, accessTokens } = services(() => Promise.reject(new LegacyAccessTokenRetiredError()));
    const res = fakeRes();
    const next = jest.fn();
    createTryUserAuthMiddleware(authSession, accessTokens)(fakeRequest('legacy-value'), res as unknown as Response, next as NextFunction);
    await new Promise((resolve) => setImmediate(resolve));
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.body).toBeNull();
    expect(res.statusCode).toBe(0);
  });

  it('continues with the user context and Auth-Version header for a live credential', async () => {
    const user = userStub();
    const { authSession, accessTokens } = services(async () => lookupOf({ legacy: true, user }));
    const res = fakeRes();
    const next = jest.fn();
    createAuthMiddleware(authSession, accessTokens, 0)(fakeRequest('legacy-value'), res as unknown as Response, next as NextFunction);
    await new Promise((resolve) => setImmediate(resolve));
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.locals['id']).toBe(7);
    expect(res.locals['use_access_token']).toBe(true);
    expect(res.headers['auth-version']).toBe(AUTH_VERSION_VALUE);
  });
});
