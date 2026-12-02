import { Controller, Delete, Get, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { apiErrorMsg, apiErrorStatus, apiErrorT, apiSuccess, apiSuccessT } from '../common/api-response';
import { unmarshal } from '../common/json';
import { ROLE_ROOT_USER } from '../common/constants';
import { newMessage } from '../common/message';
import { DatabaseService } from '../db/database';
import { getAuthIdentity, getStepUpIdentity } from '../middleware/dashboard-auth';
import { setAuthNoStore } from '../middleware/disable-cache';
import { consumeSecurityProof } from '../middleware/secure-verification';
import {
  deletePasskeyByUserIDWithAuthVersion,
  getPasskeyByUserId,
  PasskeyDisabledError,
  PasskeyNotFoundError,
  PasskeyRPIDInvalidError,
  PasskeyRPIDUnavailableError,
} from '../model/passkey';
import { getUserCache } from '../model/user';
import { revokeAllUserSessions } from '../model/user-session';
import { AuditLogService } from '../service/audit-log';
import { AuthorizationService } from '../service/authorization';
import { AuthSessionService } from '../service/auth-session';
import { AuthTokenInvalidError } from '../service/auth-token';
import {
  PasskeyInvalidRequestError,
  PasskeyService,
  PasskeyVerificationError,
} from '../service/passkey';
import {
  SecurityVerificationService,
  VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET,
  VERIFICATION_SCOPE_PASSKEY_REGISTER,
  type VerificationOperation,
} from '../service/security-verification';
import {
  authRotationData,
  completeLoginResponse,
  recordLoginAudit,
  writeSecurityOperationError,
} from './auth-response';

@Controller('api/user/passkey')
export class PasskeyAccountController {
  constructor(
    private readonly passkey: PasskeyService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get()
  async status(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getAuthIdentity(res);
    if (!identity) {
      writeSecurityOperationError(req, res, new AuthTokenInvalidError());
      return;
    }
    try {
      apiSuccess(res, await this.passkey.status(identity));
    } catch (error) {
      writePasskeyError(req, res, error);
    }
  }

  @Post('register/begin')
  async beginRegistration(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (!identity) {
      apiErrorT(res, 'The current sign-in method does not support security verification');
      return;
    }
    try {
      if (!(await this.passkey.isEnabled())) throw new PasskeyDisabledError();
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_PASSKEY_REGISTER,
      });
      if (!authorization) return;
      apiSuccess(res, await this.passkey.beginRegistration(req, identity, authorization));
    } catch (error) {
      writePasskeyError(req, res, error);
    }
  }

  @Post('register/finish')
  async finishRegistration(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (!identity) {
      apiErrorT(res, 'The current sign-in method does not support security verification');
      return;
    }
    try {
      let body: unknown;
      try {
        body = decodePasskeyBody(req);
      } catch {
        apiErrorT(res, 'Invalid Passkey verification request');
        return;
      }
      const bundle = await this.passkey.finishRegistration(req, identity, body);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.passkey_register', {});
      apiSuccessT(res, 'Passkey registered successfully', authRotationData(bundle));
    } catch (error) {
      writePasskeyError(req, res, error);
    }
  }

  @Delete()
  async delete(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (!identity) {
      apiErrorT(res, 'The current sign-in method does not support security verification');
      return;
    }
    try {
      const bundle = await this.passkey.delete(identity);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.passkey_delete', {});
      apiSuccessT(res, 'Passkey removed successfully', authRotationData(bundle));
    } catch (error) {
      writePasskeyError(req, res, error);
    }
  }

  @Post('verify/begin')
  async beginVerification(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (!identity) {
      writeSecurityOperationError(req, res, new AuthTokenInvalidError());
      return;
    }
    let request: { operation: VerificationOperation; rpId: string };
    try {
      request = decodeVerificationOperation(req);
    } catch {
      apiErrorT(res, 'Invalid Passkey verification request');
      return;
    }
    try {
      apiSuccess(res, await this.passkey.beginStepUp(req, identity, request.operation, request.rpId));
    } catch (error) {
      if (error instanceof PasskeyNotFoundError) {
        apiErrorT(res, 'No Passkey is registered.');
        return;
      }
      writePasskeyError(req, res, error);
    }
  }

  @Post('verify/finish')
  async finishVerification(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    const identity = getStepUpIdentity(res);
    if (!identity) {
      apiErrorT(res, 'The current sign-in method does not support security verification');
      return;
    }
    try {
      let body: unknown;
      try {
        body = decodePasskeyBody(req);
      } catch {
        apiErrorT(res, 'Invalid Passkey verification request');
        return;
      }
      const proof = await this.passkey.finishStepUp(req, identity, body);
      await this.auditLog.recordUserSecurityAudit(req, res, identity.userId, 'user.security_verify', {
        method: proof.method,
        scope: proof.scope,
      });
      apiSuccess(res, proof);
    } catch (error) {
      if (error instanceof PasskeyNotFoundError) {
        apiErrorT(res, 'No Passkey is registered.');
        return;
      }
      writePasskeyError(req, res, error);
    }
  }
}

@Controller('api/user')
export class PasskeyAdminController {
  constructor(
    private readonly database: DatabaseService,
    private readonly securityVerification: SecurityVerificationService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Delete(':id/reset_passkey')
  async reset(@Req() req: Request, @Res() res: Response, @Param('id') rawId: string): Promise<void> {
    const userId = parseUserID(rawId);
    if (userId === null) {
      apiErrorT(res, 'Invalid user ID');
      return;
    }
    try {
      const target = await getUserCache(this.database.main, userId);
      const operatorRole = res.locals['role'] as number;
      if (operatorRole !== ROLE_ROOT_USER && operatorRole <= target.role) {
        apiErrorMsg(res, 'no permission');
        return;
      }
      const authorization = await consumeSecurityProof(req, res, this.securityVerification, {
        scope: VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET,
        context: { user_id: target.id },
      });
      if (!authorization) return;
      try {
        await getPasskeyByUserId(this.database.main, target.id);
      } catch (error) {
        if (error instanceof PasskeyNotFoundError) {
          apiErrorT(res, 'No Passkey is registered.');
          return;
        }
        throw error;
      }
      await deletePasskeyByUserIDWithAuthVersion(this.database.main, this.database.mainSource.engine, target.id);
      await revokeAllUserSessions(this.database.main, this.database.mainSource.engine, target.id, 'admin_passkey_reset');
      await this.auditLog.recordManageAudit(req, res, authorization.userId, target.id, 'user.reset_passkey', {
        username: target.username,
        id: target.id,
        verification_method: authorization.method,
      });
      apiSuccessT(res, 'Passkey reset successfully', null);
    } catch (error) {
      writePasskeyError(req, res, error);
    }
  }
}

@Controller('api/user/passkey/login')
export class PasskeyController {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly passkey: PasskeyService,
    private readonly authSession: AuthSessionService,
    private readonly database: DatabaseService,
  ) {}

  @Post('begin')
  async begin(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      let body: unknown;
      try {
        body = decodePasskeyBody(req);
      } catch {
        apiErrorT(res, 'Invalid Passkey verification request');
        return;
      }
      if (body === null) body = {};
      if (typeof body !== 'object' || Array.isArray(body)) {
        apiErrorT(res, 'Invalid Passkey verification request');
        return;
      }
      const hint = (body as Record<string, unknown>)['rp_id'];
      if (hint !== undefined && hint !== null && typeof hint !== 'string') {
        apiErrorT(res, 'Invalid Passkey verification request');
        return;
      }
      const result = await this.passkey.beginLogin(req, typeof hint === 'string' ? hint : '');
      apiSuccess(res, result);
    } catch (error) {
      writePasskeyError(req, res, error);
    }
  }

  @Post('finish')
  async finish(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      let body: unknown;
      try {
        body = decodePasskeyBody(req);
      } catch {
        apiErrorT(res, 'Invalid Passkey verification request');
        return;
      }
      const bundle = await this.passkey.finishLogin(
        req,
        body,
        { ip: req.ip ?? '', userAgent: req.get('user-agent') ?? '' },
      );
      const identity = await completeLoginResponse(this.database, this.authSession, this.authorization, res, bundle);
      recordLoginAudit(req, res, true, identity.userId);
    } catch (error) {
      recordLoginAudit(req, res, false);
      writePasskeyError(req, res, error);
    }
  }
}

@Controller('api/user/login/passkey')
export class LoginPasskeyController {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly passkey: PasskeyService,
    private readonly authSession: AuthSessionService,
    private readonly database: DatabaseService,
  ) {}

  @Post('begin')
  async begin(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      let body: unknown;
      try {
        body = decodePasskeyBody(req);
      } catch {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      const fields = body as Record<string, unknown>;
      const flowToken = fields['flow_token'];
      const hint = fields['rp_id'];
      if (
        typeof flowToken !== 'string' || flowToken === '' ||
        (hint !== undefined && hint !== null && typeof hint !== 'string')
      ) {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      const result = await this.passkey.beginLoginFactor(
        req,
        flowToken,
        typeof hint === 'string' ? hint : '',
      );
      apiSuccess(res, result);
    } catch (error) {
      writePasskeyError(req, res, error);
    }
  }

  @Post('finish')
  async finish(@Req() req: Request, @Res() res: Response): Promise<void> {
    setAuthNoStore(res);
    try {
      let body: unknown;
      try {
        body = decodePasskeyBody(req);
      } catch {
        apiErrorT(res, 'Invalid parameters');
        return;
      }
      const bundle = await this.passkey.finishLoginFactor(
        req,
        body,
        { ip: req.ip ?? '', userAgent: req.get('user-agent') ?? '' },
      );
      const identity = await completeLoginResponse(this.database, this.authSession, this.authorization, res, bundle);
      recordLoginAudit(req, res, true, identity.userId);
    } catch (error) {
      recordLoginAudit(req, res, false);
      writePasskeyError(req, res, error);
    }
  }
}

function parseUserID(value: string): number | null {
  if (!/^[+-]?\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function decodeVerificationOperation(req: Request): { operation: VerificationOperation; rpId: string } {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new TypeError('invalid verification operation');
  const body: unknown = unmarshal(req.body.toString('utf8'));
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError('invalid verification operation');
  }
  const fields = body as Record<string, unknown>;
  for (const field of ['rp_id', 'scope']) {
    if (fields[field] !== undefined && fields[field] !== null && typeof fields[field] !== 'string') {
      throw new TypeError('invalid verification operation');
    }
  }
  return {
    operation: {
      scope: typeof fields['scope'] === 'string' ? fields['scope'] : '',
      context: fields['context'],
    },
    rpId: typeof fields['rp_id'] === 'string' ? fields['rp_id'] : '',
  };
}

function decodePasskeyBody(req: Request): unknown {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return {};
  return unmarshal(req.body.toString('utf8'));
}

function writePasskeyError(req: Request, res: Response, error: unknown): void {
  if (error instanceof PasskeyInvalidRequestError || error instanceof PasskeyDisabledError) {
    apiErrorT(res, error.message);
    return;
  }
  if (error instanceof PasskeyNotFoundError) {
    res.locals['security_error_code'] = 'PASSKEY_NOT_FOUND';
    apiErrorStatus(res, 200, newMessage('No Passkey is registered.'), { code: 'PASSKEY_NOT_FOUND' });
    return;
  }
  if (error instanceof PasskeyRPIDUnavailableError || error instanceof PasskeyRPIDInvalidError) {
    const code = error instanceof PasskeyRPIDUnavailableError
      ? 'PASSKEY_RP_ID_UNAVAILABLE'
      : 'PASSKEY_RP_ID_INVALID';
    res.locals['security_error_code'] = code;
    apiErrorStatus(res, 200, newMessage(error.message), { code });
    return;
  }
  if (error instanceof PasskeyVerificationError) {
    res.locals['security_error_code'] = 'SECURITY_VERIFICATION_FAILED';
    apiErrorStatus(res, 200, newMessage('Verification failed. Please try again.'), {
      code: 'SECURITY_VERIFICATION_FAILED',
    });
    return;
  }
  writeSecurityOperationError(req, res, error);
}
