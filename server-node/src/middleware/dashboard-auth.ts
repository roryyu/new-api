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

import { NextFunction, Request, Response } from 'express';

import { apiErrorStatus } from '../common/api-response';
import { newMessage } from '../common/message';
import { isValidRole, ROLE_ADMIN_USER, USER_STATUS_ENABLED } from '../common/constants';
import { sysError, sysLog } from '../common/sys-log';
import { logText } from '../common/log-text';
import {
  CONTEXT_KEY_USER_EMAIL,
  CONTEXT_KEY_USER_GROUP,
  CONTEXT_KEY_USER_ID,
  CONTEXT_KEY_USER_NAME,
  CONTEXT_KEY_USER_QUOTA,
  CONTEXT_KEY_USER_SETTING,
  CONTEXT_KEY_USER_STATUS,
} from '../constant/context';
import { UserNotFoundError, type UserBase } from '../model/user';
import { UserSessionNotFoundError } from '../model/user-session';
import type { AuthSessionIdentity } from '../model/auth-flow';
import {
  ACCESS_TOKEN_SESSION_PREFIX,
  ACCESS_TOKEN_SESSION_VERSION,
  AccessTokenExpiredError,
  LegacyAccessTokenRetiredError,
  accessTokenFingerprint,
  accessTokenScopes,
  accessTokenSessionId,
} from '../model/user-access-token';
import { accessTokenRouteRule } from './access-token-routes';
import { AuthSessionService, LoginSessionRevokedError } from '../service/auth-session';
import { AccessTokenService, type AccessTokenLookup } from '../service/access-token';
import { AuthTokenExpiredError, AuthTokenInvalidError, parseDashboardAccessToken } from '../service/auth-token';

const AUTH_IDENTITY_KEY = 'auth_identity';
const ACCESS_TOKEN_IDENTITY_KEY = 'access_token_identity';
const ACCESS_TOKEN_LOOKUP_KEY = 'access_token_lookup';
const ACCESS_TOKEN_AUDIT_PARAMS_KEY = 'access_token_audit_params';

/** The value of the `Auth-Version` response header. */
export const AUTH_VERSION_VALUE = '864b7076dbcd0a3c01b5520316720ebf';

export function getAuthIdentity(res: Response): AuthSessionIdentity | null {
  const value = res.locals[AUTH_IDENTITY_KEY];
  if (!value || typeof value !== 'object') return null;
  return value as AuthSessionIdentity;
}

export function getSessionAuthIdentity(res: Response): AuthSessionIdentity | null {
  const identity = getAuthIdentity(res);
  if (!identity || identity.sessionId.startsWith(ACCESS_TOKEN_SESSION_PREFIX)) return null;
  if (
    identity.userId <= 0 ||
    identity.sessionId === '' ||
    identity.userAuthVersion <= 0 ||
    identity.sessionVersion <= 0
  ) return null;
  return identity;
}

export function getStepUpIdentity(res: Response): AuthSessionIdentity | null {
  const sessionIdentity = getSessionAuthIdentity(res);
  if (sessionIdentity !== null) return sessionIdentity;
  const value = res.locals[ACCESS_TOKEN_IDENTITY_KEY];
  if (!value || typeof value !== 'object') return null;
  const identity = value as AuthSessionIdentity;
  return identity.userId > 0 && identity.sessionId !== '' ? identity : null;
}

export function setAccessTokenAuditParam(res: Response, key: string, value: unknown): void {
  const params = res.locals[ACCESS_TOKEN_AUDIT_PARAMS_KEY];
  if (params !== null && typeof params === 'object' && !Array.isArray(params)) {
    (params as Record<string, unknown>)[key] = value;
  }
}

export function authorizationToken(header: string | undefined): { value: string; ok: boolean } {
  const trimmed = (header ?? '').trim();
  if (trimmed === '') return { value: '', ok: false };
  const parts = trimmed.split(/\s+/).filter((part) => part !== '');
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') return { value: parts[1], ok: true };
  if (parts.length !== 1) return { value: '', ok: false };
  return { value: parts[0], ok: parts[0] !== '' };
}

export type DashboardCredentialKind = 'unmatched' | 'internal' | 'pat';

export interface CredentialResult {
  kind: DashboardCredentialKind;
  user: UserBase | null;
  identity: AuthSessionIdentity | null;
  lookup: AccessTokenLookup | null;
  error: unknown;
}

export async function classifyDashboardCredential(
  authSession: AuthSessionService,
  accessTokens: AccessTokenService,
  req: Request,
  res: Response,
): Promise<CredentialResult> {
  const { value: raw, ok } = authorizationToken(req.headers['authorization'] as string | undefined);
  if (!ok) return { kind: 'unmatched', user: null, identity: null, lookup: null, error: null };

  const parsed = await parseDashboardAccessToken(raw);
  if (parsed.internal) {
    if (parsed.error) return { kind: 'internal', user: null, identity: null, lookup: null, error: parsed.error };
    const identity = parsed.identity!;
    try {
      const { user } = await authSession.validateLoginSession(identity);
      return { kind: 'internal', user, identity, lookup: null, error: null };
    } catch (error) {
      return { kind: 'internal', user: null, identity: null, lookup: null, error };
    }
  }

  const cached = res.locals[ACCESS_TOKEN_LOOKUP_KEY];
  let lookup: AccessTokenLookup;
  try {
    lookup = cached !== null && typeof cached === 'object' && cached.ref === accessTokenFingerprint(raw)
      ? cached as AccessTokenLookup
      : await accessTokens.lookup(raw);
  } catch (error) {
    // The original implementation records a lookup failure in `accessTokenLookup.err` instead of aborting,
    // so it always reaches `writeDashboardAuthError`; a rejected promise here would
    // answer a retired legacy token with 500 rather than the original implementation's 401.
    return { kind: 'unmatched', user: null, identity: null, lookup: null, error };
  }
  res.locals[ACCESS_TOKEN_LOOKUP_KEY] = lookup;
  if (lookup.user === null) return { kind: 'unmatched', user: null, identity: null, lookup, error: lookup.error };
  if (lookup.error !== null) return { kind: 'pat', user: null, identity: null, lookup, error: lookup.error };
  const identity: AuthSessionIdentity = {
    userId: lookup.user.id,
    sessionId: '',
    userAuthVersion: lookup.user.authVersion,
    sessionVersion: 0,
  };
  return { kind: 'pat', user: lookup.user, identity, lookup, error: null };
}

async function authenticateDashboardRequest(
  authSession: AuthSessionService,
  accessTokens: AccessTokenService,
  req: Request,
  res: Response,
): Promise<CredentialResult> {
  const result = await classifyDashboardCredential(authSession, accessTokens, req, res);
  if (result.error !== null) return result;
  if (result.kind === 'unmatched') return { ...result, error: new AuthTokenInvalidError() };
  return result;
}

export function abortWithWebMessage(
  res: Response,
  status: number,
  code: string,
  message: ReturnType<typeof newMessage>,
): void {
  const fields: Record<string, unknown> = {};
  if (code !== '') fields['code'] = code;
  apiErrorStatus(res, status, message, fields);
}

export function writeDashboardAuthError(res: Response, error: unknown): void {
  if (error instanceof AccessTokenExpiredError) {
    abortWithWebMessage(res, 401, 'ACCESS_TOKEN_EXPIRED', newMessage('Unauthorized, the access token has expired'));
    return;
  }
  if (error instanceof LegacyAccessTokenRetiredError) {
    abortWithWebMessage(res, 401, 'ACCESS_TOKEN_LEGACY_RETIRED', newMessage('Legacy access tokens have been retired. Create a new access token in security settings'));
    return;
  }
  if (error instanceof AuthTokenExpiredError) {
    abortWithWebMessage(res, 401, 'AUTH_TOKEN_EXPIRED', newMessage('Unauthorized, not logged in and no access token provided'));
    return;
  }
  if (error instanceof LoginSessionRevokedError || error instanceof UserNotFoundError || error instanceof UserSessionNotFoundError) {
    // The original implementation maps a not-found error to revoked, and a deleted session row reaches it unchanged.
    abortWithWebMessage(res, 401, 'AUTH_SESSION_REVOKED', newMessage('Unauthorized, not logged in and no access token provided'));
    return;
  }
  if (error instanceof AuthTokenInvalidError) {
    abortWithWebMessage(res, 401, 'AUTH_UNAUTHORIZED', newMessage('Unauthorized, invalid access token'));
    return;
  }
  sysLog(logText('dashboard authentication error: %s', error instanceof Error ? error.message : String(error)));
  abortWithWebMessage(res, 500, 'AUTH_INTERNAL_ERROR', newMessage('Database error, please contact the administrator'));
}

export async function authHelper(
  authSession: AuthSessionService,
  accessTokens: AccessTokenService,
  minRole: number,
  req: Request,
  res: Response,
  next: NextFunction,
  adminAudit?: (req: Request, res: Response, next: NextFunction) => void,
  ownsRoute?: (req: Request) => boolean,
): Promise<void> {
  // Express matched this gate's parameterised pattern on URL shape alone, so a
  // static sibling route (which Gin would have preferred) is still in play. That
  // route declares its own chain, and this gate must not even authenticate for
  // it: the original implementation's `userRoute.GET("/groups")` carries no auth middleware at all, so an
  // anonymous request here must reach the handler untouched.
  if (ownsRoute !== undefined && !ownsRoute(req)) {
    next();
    return;
  }
  const result = await authenticateDashboardRequest(authSession, accessTokens, req, res);
  if (result.error) {
    if (result.lookup?.user !== null && result.lookup?.user !== undefined && result.error instanceof AccessTokenExpiredError) {
      setAccessTokenAuditParam(res, 'failure_reason', 'expired');
    }
    writeDashboardAuthError(res, result.error);
    return;
  }
  const user = result.user!;
  if (user.status !== USER_STATUS_ENABLED) {
    abortWithWebMessage(res, 401, 'AUTH_USER_DISABLED', newMessage('User has been banned'));
    return;
  }
  if (user.role < minRole) {
    abortWithWebMessage(res, 403, 'AUTH_INSUFFICIENT_PRIVILEGE', newMessage('Unauthorized, insufficient privileges'));
    return;
  }
  const useAccessToken = result.kind === 'pat';
  if (useAccessToken && !enforceAccessTokenRoute(req, res, result.lookup!)) return;
  if (user.username.trim() === '' || !isValidRole(user.role)) {
    abortWithWebMessage(res, 401, 'AUTH_USER_INVALID', newMessage('Unauthorized, invalid user info'));
    return;
  }
  setDashboardAuthContext(res, user, result.identity!, useAccessToken);
  if (useAccessToken) await setAccessTokenContext(accessTokens, res, result.lookup!);
  // admin/root writes get the audit fallback from the
  // authentication chain itself, so a new privileged route is traced without wiring.
  if (adminAudit !== undefined && minRole >= ROLE_ADMIN_USER) {
    adminAudit(req, res, next);
    return;
  }
  next();
}

function enforceAccessTokenRoute(req: Request, res: Response, lookup: AccessTokenLookup, writeResponse = true): boolean {
  const key = `${req.method} ${req.path}`;
  const rule = accessTokenRouteRule(req.method, req.path);
  if (rule?.kind === 'session') {
    setAccessTokenAuditParam(res, 'failure_reason', 'session_required');
    if (writeResponse) abortWithWebMessage(res, 403, 'AUTH_SESSION_REQUIRED', newMessage('a dashboard login session is required'));
    return false;
  }
  if (lookup.legacy) return true;
  if (rule === undefined) {
    sysError(logText('access token route is not declared: %s', key));
    setAccessTokenAuditParam(res, 'failure_reason', 'route_undeclared');
    if (writeResponse) abortWithWebMessage(res, 403, 'ACCESS_TOKEN_ROUTE_UNDECLARED', newMessage('Unauthorized, insufficient privileges'));
    return false;
  }
  if (rule.kind === 'any' || lookup.token === null || accessTokenScopes(lookup.token).includes(rule.scope)) return true;
  setAccessTokenAuditParam(res, 'required_scope', rule.scope);
  setAccessTokenAuditParam(res, 'failure_reason', 'scope_denied');
  if (writeResponse) abortWithWebMessage(res, 403, 'ACCESS_TOKEN_SCOPE_DENIED', newMessage('The access token lacks the required permission: {{scope}}', { scope: rule.scope }));
  return false;
}

async function setAccessTokenContext(accessTokens: AccessTokenService, res: Response, lookup: AccessTokenLookup): Promise<void> {
  if (res.locals[ACCESS_TOKEN_IDENTITY_KEY] !== undefined) return;
  res.locals['access_token_legacy'] = lookup.legacy;
  res.locals['access_token_ref'] = lookup.ref;
  res.locals['access_token_id'] = lookup.token?.id ?? 0;
  res.locals['access_token_scopes'] = lookup.token === null ? [] : accessTokenScopes(lookup.token);
  if (lookup.token !== null && lookup.user !== null) {
    res.locals[ACCESS_TOKEN_IDENTITY_KEY] = {
      userId: lookup.user.id,
      sessionId: accessTokenSessionId(lookup.token.id),
      userAuthVersion: lookup.user.authVersion,
      sessionVersion: ACCESS_TOKEN_SESSION_VERSION,
    };
    try {
      await accessTokens.touch(lookup.token, res.locals['access_token_ip'] ?? '');
    } catch (error) {
      sysError(logText('access token last-use update failed (token_id=%d): %s', lookup.token.id, error instanceof Error ? error.message : String(error)));
    }
  }
}

function setDashboardAuthContext(res: Response, user: UserBase, identity: AuthSessionIdentity, useAccessToken: boolean): void {
  res.setHeader('Auth-Version', AUTH_VERSION_VALUE);
  res.locals['role'] = user.role;
  res.locals[CONTEXT_KEY_USER_ID] = user.id;
  res.locals['session_id'] = identity.sessionId;
  res.locals['auth_version'] = identity.userAuthVersion;
  res.locals['session_version'] = identity.sessionVersion;
  res.locals['use_access_token'] = useAccessToken;
  res.locals[CONTEXT_KEY_USER_NAME] = user.username;
  res.locals['group'] = user.group;
  res.locals[CONTEXT_KEY_USER_GROUP] = user.group;
  res.locals[CONTEXT_KEY_USER_QUOTA] = user.quota;
  res.locals[CONTEXT_KEY_USER_STATUS] = user.status;
  res.locals[CONTEXT_KEY_USER_EMAIL] = user.email;
  res.locals[CONTEXT_KEY_USER_SETTING] = user.setting;
  res.locals[AUTH_IDENTITY_KEY] = identity;
}

export function createAuthMiddleware(
  authSession: AuthSessionService,
  accessTokens: AccessTokenService,
  minRole: number,
  adminAudit?: (req: Request, res: Response, next: NextFunction) => void,
  ownsRoute?: (req: Request) => boolean,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    void authHelper(authSession, accessTokens, minRole, req, res, next, adminAudit, ownsRoute).catch((error: unknown) =>
      writeDashboardAuthError(res, error),
    );
  };
}

/**
 * Whether a request addressed by `PUT/GET/DELETE /api/user/<segment>/…` really
 * names an account. User ids are integers, so anything else is a static route
 * that merely has the same shape as `/api/user/:id`; that route belongs to the
 * module declaring it, including its authentication and privilege floor.
 */
export function addressesUserAccount(req: Request): boolean {
  return /^\d+$/.test(req.path.split('/')[3] ?? '');
}

export function createTryUserAuthMiddleware(
  authSession: AuthSessionService,
  accessTokens: AccessTokenService,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    void classifyDashboardCredential(authSession, accessTokens, req, res).then((result) => {
      if (result.error instanceof LegacyAccessTokenRetiredError) {
        next();
        return;
      }
      if (result.error) {
        writeDashboardAuthError(res, result.error);
        return;
      }
      if (result.kind === 'pat' && (result.user === null || result.user.status !== USER_STATUS_ENABLED || !enforceAccessTokenRoute(req, res, result.lookup!, false))) {
        next();
        return;
      }
      if (result.kind !== 'unmatched' && result.user !== null) {
        if (result.user.status !== USER_STATUS_ENABLED) {
          next();
          return;
        }
        setDashboardAuthContext(res, result.user, result.identity!, result.kind === 'pat');
        if (result.kind === 'pat') void setAccessTokenContext(accessTokens, res, result.lookup!);
      }
      next();
    }).catch((error: unknown) => writeDashboardAuthError(res, error));
  };
}
