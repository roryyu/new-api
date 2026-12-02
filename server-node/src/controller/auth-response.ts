import type { Request, Response } from 'express';

import { apiErrorStatus } from '../common/api-response';
import { logText } from '../common/log-text';
import { newMessage } from '../common/message';
import { REQUEST_ID_KEY } from '../common/request-id';
import { sysError, sysLog } from '../common/sys-log';
import type { DatabaseService } from '../db/database';
import { UserNotFoundError, getSelfUserById, updateUserLastLoginAt } from '../model/user';
import type { AuthorizationService } from '../service/authorization';
import { UserSessionInactiveError, UserSessionInvalidError, UserSessionNotFoundError } from '../model/user-session';
import {
  AuthSessionService,
  type AuthBundle,
  authSessionErrorCode,
} from '../service/auth-session';
import {
  ProofConsumedError,
  ProofContextError,
  ProofMethodError,
  ProofScopeError,
  parseAccessToken,
} from '../service/auth-token';
import { loginVerificationErrorCode } from '../service/login-verification';
import { AccessTokenVerificationForbiddenError } from '../service/access-token';
import {
  SecurityActionForbiddenError,
  SecurityContextInvalidError,
  SecurityVerificationFlowRequiredError,
  TwoFAAlreadyEnabledError,
} from '../service/security-verification';
import { buildSelfUserData } from './self-user';

export function writeAuthSessionError(req: Request, res: Response, error: unknown): void {
  let { status, code } = authSessionErrorCode(error);
  if (error instanceof UserNotFoundError || error instanceof UserSessionNotFoundError ||
      error instanceof UserSessionInactiveError || error instanceof UserSessionInvalidError) {
    status = 401;
    code = 'AUTH_UNAUTHORIZED';
  }
  if (status === 500) {
    sysError(logText(
      'auth session internal error (%s %s): %s',
      req.method,
      req.path,
      error instanceof Error ? error.message : String(error),
    ));
  }
  res.status(status).json({ success: false, code, message: statusText(status) });
}

export function writeSecurityOperationError(req: Request, res: Response, error: unknown): void {
  const mapped = securityOperationErrorCode(error) ?? loginVerificationErrorCode(error);
  if (mapped) {
    res.locals['security_error_code'] = mapped.code;
    if (mapped.status === 200) {
      apiErrorStatus(res, mapped.status, newMessage(mapped.message), { code: mapped.code });
    } else {
      res.status(mapped.status).json({
        success: false,
        code: mapped.code,
        message: mapped.message,
      });
    }
    return;
  }
  writeAuthSessionError(req, res, error);
}

export async function completeLoginResponse(
  database: DatabaseService,
  authSession: AuthSessionService,
  authorization: AuthorizationService,
  res: Response,
  bundle: AuthBundle,
): Promise<Awaited<ReturnType<typeof parseAccessToken>>> {
  const identity = await parseAccessToken(bundle.access_token);
  const self = await getSelfUserById(database.main, identity.userId);
  const now = Math.floor(Date.now() / 1000);
  try {
    await updateUserLastLoginAt(database.main, identity.userId, now);
  } catch (error) {
    sysError(logText(
      'login last_login_at update failed (user_id=%d error_type=%s)',
      identity.userId,
      error instanceof Error ? error.name : 'unknown',
    ));
  }
  await authSession.writeRefreshCookie(res, bundle.refreshToken);
  res.status(200).json({
    success: true,
    message: '',
    data: {
      access_token: bundle.access_token,
      token_type: bundle.token_type,
      access_expires_at: bundle.access_expires_at,
      session: bundle.session,
      user: buildSelfUserData(self, self.role, authorization.capabilities(identity.userId, self.role)),
    },
  });
  return identity;
}

export function authRotationData(bundle: AuthBundle | null): Record<string, unknown> {
  if (bundle === null) return {};
  return {
    access_token: bundle.access_token,
    token_type: bundle.token_type,
    access_expires_at: bundle.access_expires_at,
    session: bundle.session,
  };
}

export function recordLoginAudit(req: Request, res: Response, success: boolean, userId = 0): void {
  const requestId = res.locals[REQUEST_ID_KEY];
  const safeRequestId = typeof requestId === 'string' ? requestId : '';
  if (success) {
    sysLog(logText(
      'login authentication succeeded (user_id=%d request_id=%s)',
      userId,
      safeRequestId,
    ));
    return;
  }
  sysLog(logText('login authentication failed (request_id=%s method=%s)', safeRequestId, req.method));
}

function securityOperationErrorCode(error: unknown): { status: number; code: string; message: string } | null {
  if (error instanceof SecurityContextInvalidError) {
    return { status: 400, code: 'SECURITY_CONTEXT_INVALID', message: error.message };
  }
  if (error instanceof SecurityActionForbiddenError || error instanceof AccessTokenVerificationForbiddenError) {
    return { status: 403, code: 'SECURITY_ACTION_FORBIDDEN', message: error.message };
  }
  if (error instanceof SecurityVerificationFlowRequiredError) {
    return { status: 400, code: 'SECURITY_VERIFICATION_FLOW_REQUIRED', message: error.message };
  }
  if (error instanceof TwoFAAlreadyEnabledError) {
    return { status: 200, code: 'TWOFA_ALREADY_ENABLED', message: error.message };
  }
  if (error instanceof ProofMethodError) {
    return { status: 200, code: 'SECURITY_PROOF_METHOD_MISMATCH', message: 'This verification method is not allowed for this action.' };
  }
  if (error instanceof ProofScopeError) {
    return { status: 200, code: 'SECURITY_PROOF_SCOPE_MISMATCH', message: 'Verification does not match this action.' };
  }
  if (error instanceof ProofConsumedError) {
    return { status: 403, code: 'SECURITY_PROOF_CONSUMED', message: 'This verification has already been used. Please verify again.' };
  }
  if (error instanceof ProofContextError) {
    return { status: 403, code: 'SECURITY_PROOF_CONTEXT_MISMATCH', message: "Verification does not match this action's details. Please verify again." };
  }
  return null;
}

function statusText(status: number): string {
  switch (status) {
    case 400:
      return 'Bad Request';
    case 401:
      return 'Unauthorized';
    case 403:
      return 'Forbidden';
    case 404:
      return 'Not Found';
    case 409:
      return 'Conflict';
    case 429:
      return 'Too Many Requests';
    case 500:
      return 'Internal Server Error';
    default:
      return '';
  }
}
