import type { NextFunction, Request, Response } from 'express';

import type { AuthFlowAuthorization } from '../model/auth-flow';
import { AccessTokenVerificationForbiddenError } from '../service/access-token';
import { apiErrorStatus } from '../common/api-response';
import { newMessage } from '../common/message';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { getStepUpIdentity } from './dashboard-auth';
import {
  AuthTokenExpiredError,
  AuthTokenInvalidError,
  ProofConsumedError,
  ProofContextError,
  ProofMethodError,
  ProofScopeError,
} from '../service/auth-token';
import {
  SecurityActionForbiddenError,
  SecurityContextInvalidError,
  SecurityVerificationService,
  type VerificationOperation,
} from '../service/security-verification';
import { VerificationUnavailableError } from '../service/login-verification';
import {
  LoginSessionInvalidError,
  LoginSessionRevokedError,
} from '../service/auth-session';
import { UserSessionInactiveError, UserSessionInvalidError } from '../model/user-session';

export const SECURITY_PROOF_HEADER = 'x-security-proof';

export function getSecurityAuthorization(res: Response): AuthFlowAuthorization | null {
  const value = res.locals['security_authorization'];
  return value && typeof value === 'object' ? value as AuthFlowAuthorization : null;
}

export async function consumeSecurityProof(
  req: Request,
  res: Response,
  service: SecurityVerificationService,
  operation: VerificationOperation,
): Promise<AuthFlowAuthorization | null> {
  const identity = getStepUpIdentity(res);
  if (!identity) {
    writeProofError(res, 'SECURITY_PROOF_INVALID',
      'Security verification is no longer valid. Please verify again.');
    return null;
  }
  const raw = req.get(SECURITY_PROOF_HEADER)?.trim() ?? '';
  if (raw === '') {
    writeProofError(res, 'SECURITY_PROOF_REQUIRED', 'Additional verification required');
    return null;
  }
  try {
    const authorization = await service.consumeOperationProof(raw, identity, operation);
    res.locals['security_authorization'] = authorization;
    return authorization;
  } catch (error) {
    const mapped = securityProofErrorResponse(error);
    if (!mapped) {
      sysError(logText(
        'security proof verification failed (%s)',
        error instanceof Error ? error.name : 'unknown',
      ));
      res.status(500).json({ success: false, code: 'AUTH_INTERNAL_ERROR', message: 'Please try again later.' });
      return null;
    }
    writeProofError(res, mapped.code, mapped.message, mapped.status);
    return null;
  }
}

export function createRequireSecurityProof(
  service: SecurityVerificationService,
  operation: VerificationOperation,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    if (await consumeSecurityProof(req, res, service, operation)) next();
  };
}

export function securityProofErrorResponse(error: unknown): { status: number; code: string; message: string } | null {
  if (error instanceof AuthTokenExpiredError) {
    return { status: 403, code: 'SECURITY_PROOF_EXPIRED', message: 'Security verification has expired. Please verify again.' };
  }
  if (error instanceof ProofScopeError) {
    return { status: 403, code: 'SECURITY_PROOF_SCOPE_MISMATCH', message: 'Verification does not match this action.' };
  }
  if (error instanceof SecurityContextInvalidError) {
    return { status: 400, code: 'SECURITY_CONTEXT_INVALID', message: 'The action details are invalid.' };
  }
  if (error instanceof VerificationUnavailableError) {
    return { status: 403, code: 'SECURITY_METHOD_UNAVAILABLE', message: error.message };
  }
  if (error instanceof ProofMethodError) {
    return { status: 403, code: 'SECURITY_PROOF_METHOD_MISMATCH', message: 'This verification method is not allowed for this action.' };
  }
  if (error instanceof ProofConsumedError) {
    return { status: 403, code: 'SECURITY_PROOF_CONSUMED', message: 'This verification has already been used. Please verify again.' };
  }
  if (error instanceof ProofContextError) {
    return { status: 403, code: 'SECURITY_PROOF_CONTEXT_MISMATCH', message: "Verification does not match this action's details. Please verify again." };
  }
  if (error instanceof SecurityActionForbiddenError || error instanceof AccessTokenVerificationForbiddenError) {
    return { status: 403, code: 'SECURITY_ACTION_FORBIDDEN', message: error.message };
  }
  if (error instanceof AuthTokenInvalidError || error instanceof LoginSessionInvalidError ||
      error instanceof LoginSessionRevokedError || error instanceof UserSessionInactiveError ||
      error instanceof UserSessionInvalidError) {
    return { status: 403, code: 'SECURITY_PROOF_INVALID', message: 'Security verification is no longer valid. Please verify again.' };
  }
  return null;
}

function writeProofError(res: Response, code: string, message: string, status = 403): void {
  res.locals['security_error_code'] = code;
  apiErrorStatus(res, status, newMessage(message), { code });
}
